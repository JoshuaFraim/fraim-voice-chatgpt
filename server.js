import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import {
  registerAppResource,
  registerAppTool,
  RESOURCE_MIME_TYPE,
} from "@modelcontextprotocol/ext-apps/server";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";

const voiceHtml = readFileSync("public/voice-widget.html", "utf8");

const ANTHROPIC_API_KEY = process.env.ANTHROPIC_API_KEY;
const ANTHROPIC_API_URL = "https://api.anthropic.com/v1/messages";

// --- Anthropic API helper ---

async function callClaude(messages, shortAnswer = true) {
  const systemPrompt = shortAnswer
    ? "You are a helpful AI voice assistant. Answer in 2-3 plain sentences. No markdown. No lists. Just clean spoken language suitable for text-to-speech. Be helpful, friendly, and concise."
    : "You are a helpful AI voice assistant. Answer clearly and completely. Use plain text only, no markdown. Be helpful and conversational.";

  const res = await fetch(ANTHROPIC_API_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-api-key": ANTHROPIC_API_KEY,
      "anthropic-version": "2023-06-01",
    },
    body: JSON.stringify({
      model: "claude-sonnet-4-20250514",
      max_tokens: 1024,
      system: systemPrompt,
      messages,
    }),
  });

  const data = await res.json();
  let text = "";
  for (const block of data.content || []) {
    if (block.type === "text") text += block.text;
  }
  return text.trim();
}

// --- MCP Server factory ---

function createVoiceServer() {
  const server = new McpServer({
    name: "fraim-voice",
    version: "1.0.0",
  });

  // Register the voice widget UI resource — with CSP and domain
  registerAppResource(
    server,
    "voice-widget",
    "ui://widget/voice.html",
    {},
    async () => ({
      contents: [
        {
          uri: "ui://widget/voice.html",
          mimeType: RESOURCE_MIME_TYPE,
          text: voiceHtml,
          _meta: {
            ui: {
              domain: "https://fraim-voice-chatgpt-production.up.railway.app",
              csp: {
                connectDomains: [
                  "https://fraim-voice-chatgpt-production.up.railway.app",
                ],
              },
            },
          },
        },
      ],
    })
  );

  // Tool: open voice chat — renders the widget inline
  registerAppTool(
    server,
    "open_voice_chat",
    {
      title: "Open Voice Chat",
      description:
        "Open an interactive voice chat widget. Users can tap the microphone to speak and hear AI responses read aloud.",
      inputSchema: {},
      annotations: {
        readOnlyHint: true,
        openWorldHint: false,
        destructiveHint: false,
      },
      _meta: {
        ui: { resourceUri: "ui://widget/voice.html" },
      },
    },
    async () => ({
      content: [
        {
          type: "text",
          text: "Fraim Voice chat is open. Tap the microphone to start talking.",
        },
      ],
      structuredContent: { status: "ready" },
    })
  );

  // Tool: chat — the widget calls this to get AI responses
  registerAppTool(
    server,
    "voice_chat_message",
    {
      title: "Voice Chat Message",
      description: "Send a message to the voice AI assistant and get a spoken response.",
      inputSchema: {
        message: z.string().describe("The user's message"),
        history: z
          .array(
            z.object({
              role: z.enum(["user", "assistant"]),
              content: z.string(),
            })
          )
          .optional()
          .describe("Conversation history"),
      },
      annotations: {
        readOnlyHint: false,
        openWorldHint: true,
        destructiveHint: false,
      },
      _meta: {
        ui: { resourceUri: "ui://widget/voice.html" },
      },
    },
    async (args) => {
      const message = args?.message?.trim?.() ?? "";
      if (!message) {
        return {
          content: [{ type: "text", text: "No message provided." }],
          structuredContent: { error: "No message provided" },
        };
      }

      const history = args?.history || [];
      const messages = [
        ...history,
        { role: "user", content: message },
      ];

      try {
        const reply = await callClaude(messages);
        return {
          content: [{ type: "text", text: reply }],
          structuredContent: { reply, status: "ok" },
        };
      } catch (err) {
        return {
          content: [{ type: "text", text: `Error: ${err.message}` }],
          structuredContent: { error: err.message },
        };
      }
    }
  );

  return server;
}

// --- HTTP Server ---

const port = Number(process.env.PORT ?? 8787);
const MCP_PATH = "/mcp";

const httpServer = createServer(async (req, res) => {
  if (!req.url) {
    res.writeHead(400).end("Missing URL");
    return;
  }

  const url = new URL(req.url, `http://${req.headers.host ?? "localhost"}`);

  // CORS preflight
  if (req.method === "OPTIONS" && url.pathname === MCP_PATH) {
    res.writeHead(204, {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "POST, GET, DELETE, OPTIONS",
      "Access-Control-Allow-Headers": "content-type, mcp-session-id",
      "Access-Control-Expose-Headers": "Mcp-Session-Id",
    });
    res.end();
    return;
  }

  // Health check
  if (req.method === "GET" && url.pathname === "/") {
    res.writeHead(200, { "content-type": "application/json" }).end(
      JSON.stringify({
        status: "ok",
        name: "fraim-voice-chatgpt",
        tools: ["open_voice_chat", "voice_chat_message"],
      })
    );
    return;
  }

  // Chat API (direct HTTP for the widget to call)
  if (req.method === "POST" && url.pathname === "/api/chat") {
    res.setHeader("Access-Control-Allow-Origin", "*");
    let body = "";
    for await (const chunk of req) body += chunk;
    try {
      const { messages, shortAnswer = true } = JSON.parse(body);
      const reply = await callClaude(messages, shortAnswer);
      res.writeHead(200, { "content-type": "application/json" }).end(
        JSON.stringify({ text: reply })
      );
    } catch (err) {
      res.writeHead(500, { "content-type": "application/json" }).end(
        JSON.stringify({ error: err.message })
      );
    }
    return;
  }

  // CORS preflight for /api/chat
  if (req.method === "OPTIONS" && url.pathname === "/api/chat") {
    res.writeHead(204, {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "POST, OPTIONS",
      "Access-Control-Allow-Headers": "content-type",
    });
    res.end();
    return;
  }

  // MCP endpoint
  const MCP_METHODS = new Set(["POST", "GET", "DELETE"]);
  if (url.pathname === MCP_PATH && req.method && MCP_METHODS.has(req.method)) {
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Expose-Headers", "Mcp-Session-Id");

    const server = createVoiceServer();
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined, // stateless
    });

    res.on("close", () => {
      transport.close();
      server.close();
    });

    try {
      await server.connect(transport);
      await transport.handleRequest(req, res);
    } catch (error) {
      console.error("MCP error:", error);
      if (!res.headersSent) {
        res.writeHead(500).end("Internal server error");
      }
    }
    return;
  }

  res.writeHead(404).end("Not Found");
});

httpServer.listen(port, () => {
  console.log(`Fraim Voice ChatGPT server on http://localhost:${port}${MCP_PATH}`);
});

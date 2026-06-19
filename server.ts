import express from "express";
import path from "path";
import { createServer as createViteServer } from "vite";
import { GoogleGenAI } from "@google/genai";
import dotenv from "dotenv";

dotenv.config();

const ai = new GoogleGenAI({
  apiKey: process.env.GEMINI_API_KEY,
  httpOptions: {
    headers: {
      "User-Agent": "aistudio-build",
    },
  },
});

async function generateStreamWithRetry(contents: any, systemInstruction: any) {
  const models = ["gemini-3.5-flash", "gemini-3.1-flash-lite"];
  let lastError: any = null;

  for (const model of models) {
    let delay = 1000;
    const retries = 3;

    for (let attempt = 1; attempt <= retries; attempt++) {
      try {
        console.log(`[Gemini API] Trying streaming generation with ${model} (Attempt ${attempt}/${retries})`);
        return await ai.models.generateContentStream({
          model,
          contents,
          config: {
            systemInstruction,
            temperature: 0.7,
          }
        });
      } catch (error: any) {
        lastError = error;
        const errMsg = String(error?.message || error || "");
        const errStatus = error?.status || error?.code;

        const is429 = errStatus === 429 || errMsg.includes("429") || errMsg.toLowerCase().includes("quota");
        const is503 = errStatus === 503 || errMsg.includes("503") || errMsg.toLowerCase().includes("unavailable") || errMsg.toLowerCase().includes("high demand") || errMsg.toLowerCase().includes("temporary");

        if (is429) {
          if (model === "gemini-3.5-flash") {
            console.warn(`[Gemini API] Quota limit hit on ${model}. Switching to fallback model: gemini-3.1-flash-lite...`);
            break; // try the next model
          }
        }

        if (is503 && attempt < retries) {
          console.warn(`[Gemini API] Temporary Service Spike on ${model} (Attempt ${attempt}/${retries}). Retrying in ${delay}ms...`);
          await new Promise((resolve) => setTimeout(resolve, delay));
          delay *= 2; // exponential backoff
        } else {
          if (model === "gemini-3.5-flash") {
            console.warn(`[Gemini API] Failover from ${model} to fallback model due to: ${errMsg}`);
            break; // try the next model
          } else {
            throw error;
          }
        }
      }
    }
  }
  throw lastError;
}

async function startServer() {
  const app = express();
  const PORT = 3000;

  app.use(express.json());

  // API routes FIRST
  app.post("/api/chat", async (req, res) => {
    const { message, history, systemInstruction } = req.body;

    if (!process.env.GEMINI_API_KEY) {
      console.error("GEMINI_API_KEY is missing");
      return res.status(500).json({ error: "GEMINI_API_KEY is not configured. Please add it to the Secrets panel in key settings to activate my thinking!" });
    }

    try {
      const contents = [];
      if (history && Array.isArray(history)) {
        for (const msg of history) {
          contents.push({
            role: msg.role === "user" ? "user" : "model",
            parts: [{ text: msg.content || "" }]
          });
        }
      }
      contents.push({
        role: "user",
        parts: [{ text: message }]
      });

      const responseStream = await generateStreamWithRetry(contents, systemInstruction);

      res.setHeader("Content-Type", "text/event-stream");
      res.setHeader("Cache-Control", "no-cache, no-transform");
      res.setHeader("Connection", "keep-alive");
      res.setHeader("X-Accel-Buffering", "no"); // Disable Nginx buffering

      // Send a heartbeat every 10 seconds to keep the connection alive
      const heartbeatInterval = setInterval(() => {
        if (!res.writableEnded) {
          res.write(": heartbeat\n\n");
          if ((res as any).flush) (res as any).flush();
        }
      }, 10000);

      try {
        for await (const chunk of responseStream) {
          const content = chunk.text || "";
          
          if (content) {
            res.write(`data: ${JSON.stringify({ text: content })}\n\n`);
            if ((res as any).flush) {
              (res as any).flush();
            }
          }
        }
        res.write("data: [DONE]\n\n");
      } finally {
        clearInterval(heartbeatInterval);
      }
    } catch (error: any) {
      console.error("Gemini API Error:", error);
      const errMsg = String(error?.message || error || "");
      let errorMessage = error.message || "Failed to fetch response from AI";
      
      const is503OrUnavailable = 
        error?.status === 503 || 
        error?.code === 503 || 
        errMsg.includes("503") || 
        errMsg.toLowerCase().includes("unavailable") || 
        errMsg.toLowerCase().includes("high demand") ||
        errMsg.toLowerCase().includes("temporary");

      if (is503OrUnavailable) {
        errorMessage = "The AI service is experiencing very high demand (Error 503: Service Unavailable). This is temporary, and retries have run. Please try sending your message again in a few seconds!";
      }

      if (!res.headersSent) {
        res.status(500).json({ error: errorMessage });
      } else {
        res.write(`data: ${JSON.stringify({ error: errorMessage })}\n\n`);
      }
    } finally {
      res.end();
    }
  });

  // Vite middleware for development
  if (process.env.NODE_ENV !== "production") {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: "spa",
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(process.cwd(), "dist");
    app.use(express.static(distPath));
    app.get("*", (req, res) => {
      res.sendFile(path.join(distPath, "index.html"));
    });
  }

  app.listen(PORT, "0.0.0.0", () => {
    console.log(`Server running on http://localhost:${PORT}`);
  });
}

startServer();

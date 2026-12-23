/**
 * Optional zero-dependency LLM JSON helper (supports Gemini or OpenAI REST APIs).
 * Always enforces timeout and returns null on failure so deterministic fallbacks remain 100% reliable.
 */
export async function callAiJson(aiConfig, { systemPrompt, userPrompt }) {
  if (!aiConfig || !aiConfig.enabled) return null;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), aiConfig.timeoutMs || 8000);

  try {
    if (aiConfig.provider === "gemini" && aiConfig.geminiApiKey) {
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(aiConfig.geminiModel)}:generateContent?key=${encodeURIComponent(aiConfig.geminiApiKey)}`;
      const res = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        signal: controller.signal,
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: systemPrompt }] },
          contents: [{ role: "user", parts: [{ text: userPrompt }] }],
          generationConfig: {
            temperature: 0,
            responseMimeType: "application/json",
          },
        }),
      });
      if (!res.ok) return null;
      const data = await res.json();
      const raw = data?.candidates?.[0]?.content?.parts?.[0]?.text;
      return raw ? safeJsonParse(raw) : null;
    }

    if (aiConfig.provider === "openai" && aiConfig.openaiApiKey) {
      const res = await fetch("https://api.openai.com/v1/chat/completions", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${aiConfig.openaiApiKey}`,
        },
        signal: controller.signal,
        body: JSON.stringify({
          model: aiConfig.openaiModel,
          temperature: 0,
          response_format: { type: "json_object" },
          messages: [
            { role: "system", content: systemPrompt },
            { role: "user", content: userPrompt },
          ],
        }),
      });
      if (!res.ok) return null;
      const data = await res.json();
      const raw = data?.choices?.[0]?.message?.content;
      return raw ? safeJsonParse(raw) : null;
    }

    return null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

function safeJsonParse(text) {
  try {
    return JSON.parse(text);
  } catch {
    const match = String(text).match(/\{[\s\S]*\}/);
    if (!match) return null;
    try {
      return JSON.parse(match[0]);
    } catch {
      return null;
    }
  }
}

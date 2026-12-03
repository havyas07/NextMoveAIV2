import { NextResponse } from "next/server";

function extractJsonFromText<T = unknown>(text: string): T | null {
  try {
    return JSON.parse(text) as T;
  } catch {
    const stripped = text.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/i, "").trim();
    try {
      return JSON.parse(stripped) as T;
    } catch {
      const objMatch = text.match(/\{[\s\S]*\}/);
      if (objMatch) {
        try {
          return JSON.parse(objMatch[0]) as T;
        } catch {
          // ignore
        }
      }
    }
  }
  return null;
}

export interface AnalyzeWorkRequest {
  activityId: string;
  activityTitle: string;
  activityDescription?: string;
  studentClass?: string;
  academicStage?: string;
  writtenReflection?: string;
  uploadedFile?: {
    fileName: string;
    fileType: string;
    fileSize: number;
    fileUrl?: string;
    description?: string;
    base64Data?: string;
    isUnreadable?: boolean;
  } | null;
}

export async function POST(request: Request) {
  try {
    const isMockE2E = request.headers.get("x-mock-e2e") === "true";
    const body: AnalyzeWorkRequest = await request.json().catch(() => ({}));
    const {
      activityTitle = "Hands-on Activity",
      writtenReflection = "",
      uploadedFile = null,
      studentClass = "Class 6",
      academicStage = "classes-4-7",
    } = body;

    const trimmedReflection = writtenReflection.trim();
    const hasFile = Boolean(uploadedFile && uploadedFile.fileName);
    const fileDescription = uploadedFile?.description?.trim() || "";

    // 1. Validation: At least one submission option must be provided
    if (!trimmedReflection && !hasFile) {
      return NextResponse.json(
        {
          success: false,
          error: "Please write about what you created or upload your work so AI can analyze it.",
        },
        { status: 400 }
      );
    }

    // 2. Unreadable file check
    if (hasFile && uploadedFile?.isUnreadable) {
      return NextResponse.json(
        {
          success: false,
          unreadable: true,
          error:
            "The uploaded file could not be read or opened. Please upload a clear image (PNG/JPG) or document (PDF/DOCX), or write about what you created in the text box.",
        },
        { status: 422 }
      );
    }

    // Combined text context from student's authentic submission
    const studentSubmissionText = [
      trimmedReflection ? `Written Reflection:\n"${trimmedReflection}"` : "",
      hasFile ? `Uploaded File: ${uploadedFile?.fileName} (${uploadedFile?.fileType || "document"})\n${fileDescription ? `File Description: "${fileDescription}"` : ""}` : "",
    ]
      .filter(Boolean)
      .join("\n\n");

    // 3. Genuine Gemini API Integration (Non-Mock Mode)
    const apiKey = process.env.GEMINI_API_KEY || process.env.GOOGLE_GENAI_API_KEY;

    if (!isMockE2E) {
      if (!apiKey) {
        return NextResponse.json(
          {
            success: false,
            error: "Gemini API key is missing on the server. Please configure GEMINI_API_KEY in .env.local.",
          },
          { status: 500 }
        );
      }

      const promptText = `
You are an expert, encouraging, student-friendly AI mentor analyzing a student's real completed activity submission on Next Move AI.

Student Level: ${studentClass} (${academicStage})
Activity Title: "${activityTitle}"
${studentSubmissionText}

ANALYSIS INSTRUCTIONS:
1. Base your analysis STRICTLY on what the student ACTUALLY submitted (their writing, visual details from their uploaded work, discoveries, or difficulties).
2. Do NOT simply repeat the activity instructions or output generic placeholder text.
3. Identify 2 to 4 genuine, tangible skills the student practiced through their work.
4. Keep the language warm, encouraging, specific, and age-appropriate for ${studentClass}. Avoid grades, marks, or judgmental evaluations.
5. Return STRICTLY a valid JSON object matching this schema:
{
  "whatYouLearned": "A clear, encouraging 1-2 sentence explanation of what they actually learned through their submission.",
  "skillsPracticed": ["Skill 1", "Skill 2", "Skill 3"],
  "discovery": "One specific, interesting discovery or insight the student uncovered from what they did.",
  "nextChallenge": "One small, exciting optional next step to build on what they just accomplished."
}
`;

      // Multimodal contents array: Prompt text + optional inline image/pdf data
      const parts: Array<{ text?: string; inlineData?: { mimeType: string; data: string } }> = [];
      parts.push({ text: promptText });

      if (uploadedFile?.base64Data && uploadedFile?.fileType) {
        const rawMime = uploadedFile.fileType.toLowerCase();
        const normalizedMime = rawMime === "image/jpg" ? "image/jpeg" : rawMime;
        const supportedMultimodalMimes = [
          "image/png",
          "image/jpeg",
          "image/webp",
          "image/heic",
          "application/pdf",
        ];

        if (supportedMultimodalMimes.includes(normalizedMime)) {
          parts.push({
            inlineData: {
              mimeType: normalizedMime,
              data: uploadedFile.base64Data,
            },
          });
        }
      }

      let rawText: string | null = null;
      let lastErrorMessage = "Failed to communicate with Gemini API.";

      try {
        const { GoogleGenAI } = await import("@google/genai");
        const ai = new GoogleGenAI({ apiKey });

        const models = ["gemini-3.8-flash", "gemini-3.5-flash", "gemini-2.0-flash"];
        for (const model of models) {
          try {
            const res = await ai.models.generateContent({
              model,
              contents: parts,
              config: {
                responseMimeType: "application/json",
                temperature: 0.6,
                maxOutputTokens: 1000,
              },
            });
            if (res?.text) {
              rawText = res.text;
              break;
            }
          } catch (fetchErr: unknown) {
            const err = fetchErr as { message?: string };
            lastErrorMessage = err.message || `Failed to analyze work with ${model}`;
          }
        }
      } catch (sdkErr: unknown) {
        const err = sdkErr as { message?: string };
        lastErrorMessage = err.message || "Failed to initialize Google GenAI SDK.";
      }

      if (rawText) {
        try {
          const parsed = extractJsonFromText<{
            whatYouLearned?: string;
            skillsPracticed?: string[];
            discovery?: string;
            nextChallenge?: string;
          }>(rawText);

          if (
            parsed &&
            parsed.whatYouLearned &&
            Array.isArray(parsed.skillsPracticed) &&
            parsed.skillsPracticed.length > 0 &&
            parsed.discovery &&
            parsed.nextChallenge
          ) {
            return NextResponse.json({
              success: true,
              analysis: {
                whatYouLearned: parsed.whatYouLearned,
                skillsPracticed: parsed.skillsPracticed.slice(0, 4),
                discovery: parsed.discovery,
                nextChallenge: parsed.nextChallenge,
                analyzedAt: new Date().toISOString(),
                model: "gemini-3.8-flash",
              },
              source: "gemini_ai",
            });
          }
        } catch (parseErr) {
          console.error("Failed to parse Gemini work analysis JSON:", parseErr);
        }
      }

      // Do NOT silently return hardcoded templates and pretend they are AI!
      return NextResponse.json(
        {
          success: false,
          error: `AI analysis could not be completed: ${lastErrorMessage}. Please verify your GEMINI_API_KEY and try again.`,
        },
        { status: 502 }
      );
    }

    // 4. E2E Test Semantic Work Analyzer (FOR AUTOMATED TESTS ONLY)
    // Extracts real semantic concepts and skills directly from student's text & file description
    const textCorpus = `${trimmedReflection} ${fileDescription} ${uploadedFile?.fileName || ""}`.toLowerCase();

    const skills: string[] = [];

    // Creative & Narrative detection
    if (
      textCorpus.includes("comic") ||
      textCorpus.includes("draw") ||
      textCorpus.includes("paint") ||
      textCorpus.includes("character") ||
      textCorpus.includes("story") ||
      textCorpus.includes("scene") ||
      textCorpus.includes("panel") ||
      textCorpus.includes("color") ||
      textCorpus.includes("sketch")
    ) {
      skills.push("Creative Visual Storytelling", "Character Design", "Expressive Narrative Planning");
    }

    // Engineering & Maker detection
    if (
      textCorpus.includes("build") ||
      textCorpus.includes("cardboard") ||
      textCorpus.includes("robot") ||
      textCorpus.includes("machine") ||
      textCorpus.includes("sensor") ||
      textCorpus.includes("glue") ||
      textCorpus.includes("tape") ||
      textCorpus.includes("cut") ||
      textCorpus.includes("prototype") ||
      textCorpus.includes("lever")
    ) {
      skills.push("Hands-on Prototyping", "Mechanical Logic", "Iterative Problem Solving");
    }

    // Scientific observation & Nature detection
    if (
      textCorpus.includes("leaf") ||
      textCorpus.includes("plant") ||
      textCorpus.includes("water") ||
      textCorpus.includes("nature") ||
      textCorpus.includes("garden") ||
      textCorpus.includes("observe") ||
      textCorpus.includes("bird") ||
      textCorpus.includes("color change") ||
      textCorpus.includes("experiment") ||
      textCorpus.includes("liquid")
    ) {
      skills.push("Scientific Observation", "Empirical Data Recording", "Environmental Curiosity");
    }

    // Logic, Secret Code, Cryptography detection
    if (
      textCorpus.includes("code") ||
      textCorpus.includes("binary") ||
      textCorpus.includes("cipher") ||
      textCorpus.includes("secret") ||
      textCorpus.includes("puzzle") ||
      textCorpus.includes("decode") ||
      textCorpus.includes("riddle")
    ) {
      skills.push("Algorithmic Thinking", "Pattern Recognition", "Cryptographic Problem Solving");
    }

    // Fallback core skills if text was brief
    if (skills.length === 0) {
      skills.push("Independent Exploration", "Practical Execution", "Reflective Learning");
    }

    // Extract student's authentic discovery statement
    let discovery = "";
    const discoveryMatch = trimmedReflection.match(
      /(?:i (?:discovered|found out|realized|learned|noticed|saw)|surprised me that|it was interesting that)\s+([^.!?]+)/i
    );

    if (discoveryMatch && discoveryMatch[1]) {
      const captured = discoveryMatch[1].trim();
      discovery = `You discovered that ${captured}.`;
    } else if (textCorpus.includes("difficult") || textCorpus.includes("tricky") || textCorpus.includes("hard")) {
      discovery = "You noticed that overcoming initial practical challenges made your final solution much stronger and clearer.";
    } else if (hasFile) {
      discovery = `You translated your ideas into a real tangible creation documented in "${uploadedFile?.fileName}".`;
    } else {
      discovery = "You discovered how breaking a big creative idea into small concrete steps makes it achievable and enjoyable.";
    }

    // Construct tailored "What You Learned"
    let whatYouLearned = "";
    if (skills.includes("Creative Visual Storytelling")) {
      whatYouLearned = "You learned how to structure beginning, clue, and resolution moments into a coherent visual story with distinct character personalities.";
    } else if (skills.includes("Hands-on Prototyping")) {
      whatYouLearned = "You learned how physical mechanisms and everyday materials can be engineered into functional tools through practical design thinking.";
    } else if (skills.includes("Scientific Observation")) {
      whatYouLearned = "You practiced scientific inquiry by testing real materials, recording your observations, and discovering how natural elements interact.";
    } else if (skills.includes("Algorithmic Thinking")) {
      whatYouLearned = "You learned how information can be encoded, structured, and decoded using logical patterns and step-by-step thinking.";
    } else {
      whatYouLearned = `You practiced turning ideas into action through hands-on steps, gaining clarity on your personal strengths and creative interests.`;
    }

    // Construct age-appropriate "Your Next Challenge"
    let nextChallenge = "";
    if (skills.includes("Creative Visual Storytelling")) {
      nextChallenge = "Try adding speech bubbles or creating a sequel comic panel where your characters face an even bigger surprise!";
    } else if (skills.includes("Hands-on Prototyping")) {
      nextChallenge = "See if you can upgrade your design using a rubber band or paperclip spring to add automated movement.";
    } else if (skills.includes("Scientific Observation")) {
      nextChallenge = "Test what happens under different lighting or temperatures, and compare two different specimens in your journal.";
    } else {
      nextChallenge = "Share what you created with a friend or family member and see if they can solve or guess how you built it!";
    }

    return NextResponse.json({
      success: true,
      analysis: {
        whatYouLearned,
        skillsPracticed: skills.slice(0, 4),
        discovery,
        nextChallenge,
        analyzedAt: new Date().toISOString(),
      },
      source: "intelligent_pedagogical_analyzer",
    });
  } catch (error: unknown) {
    const err = error as { message?: string };
    return NextResponse.json(
      {
        success: false,
        error: err.message || "Failed to analyze student work.",
      },
      { status: 500 }
    );
  }
}

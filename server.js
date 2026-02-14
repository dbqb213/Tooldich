import express from "express";
import fetch from "node-fetch";
import cors from "cors";
import multer from "multer";

const app = express();
const upload = multer();

app.use(cors());
app.use(express.json({ limit: "200mb" }));
app.use(express.static("public"));

// Hàm parse nhiều API key từ textarea
function parseApiKeys(keysText) {
  if (!keysText) return [];
  
  return keysText
    .split('\n')
    .map(line => line.trim())
    .filter(key => key.length > 0 && key.startsWith('AIza')); // Chỉ lấy key hợp lệ
}

// Biến lưu trạng thái key
let failedKeys = new Set(); // Lưu các key đã failed

// Reset failed keys sau 5 phút
setInterval(() => {
  if (failedKeys.size > 0) {
    failedKeys.clear();
    console.log("🔄 Đã reset danh sách key failed sau 5 phút");
  }
}, 5 * 60 * 1000);

// Hàm dịch với nhiều key
async function translateWithMultipleKeys(chunk, apiKeysText, dictionary, customPrompt, chunkIndex) {
  const keys = parseApiKeys(apiKeysText);
  
  if (keys.length === 0) {
    throw new Error("Không có API key hợp lệ");
  }
  
  // Lọc các key chưa failed
  const availableKeys = keys.filter(key => !failedKeys.has(key));
  
  if (availableKeys.length === 0) {
    // Nếu tất cả key đều failed, reset failedKeys và thử lại từ đầu
    console.log("🔄 Tất cả key đều lỗi, reset và thử lại từ đầu");
    failedKeys.clear();
    return translateWithMultipleKeys(chunk, apiKeysText, dictionary, customPrompt, chunkIndex);
  }
  
  let lastError = null;
  
  // Thử từng key
  for (let i = 0; i < availableKeys.length; i++) {
    const apiKey = availableKeys[i];
    
    try {
      console.log(`🔄 Thử key ${i + 1}/${availableKeys.length} cho chunk ${chunkIndex + 1}`);
      
      const result = await translateChunk(chunk, apiKey, dictionary, customPrompt);
      
      // Nếu thành công, log và trả về kết quả
      console.log(`✅ Key ${i + 1} thành công cho chunk ${chunkIndex + 1}`);
      return result;
      
    } catch (error) {
      console.error(`❌ Key ${i + 1} lỗi:`, error.message);
      lastError = error;
      
      // Kiểm tra nếu lỗi liên quan đến key (quota, invalid, etc.)
      const errorMsg = error.message.toLowerCase();
      if (errorMsg.includes('api_key_invalid') || 
          errorMsg.includes('quota') ||
          errorMsg.includes('rate limit') ||
          errorMsg.includes('429') ||
          errorMsg.includes('403') ||
          errorMsg.includes('permission') ||
          errorMsg.includes('not found') ||
          errorMsg.includes('invalid')) {
        
        console.log(`⚠️ Key ${i + 1} bị lỗi, đánh dấu failed và chuyển sang key tiếp theo`);
        failedKeys.add(apiKey);
      }
    }
  }
  
  // Nếu tất cả key đều lỗi
  throw new Error(`Tất cả API key đều lỗi: ${lastError?.message || 'Unknown error'}`);
}

async function translateChunk(chunk, apiKey, dictionary, customPrompt) {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${apiKey}`;
  
  // Build prompt với dictionary
  const prompt = buildPrompt(chunk, dictionary, customPrompt);
  
  const response = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json"
    },
    body: JSON.stringify({
      contents: [
        {
          parts: [
            {
              text: prompt
            }
          ]
        }
      ],
      generationConfig: {
        temperature: 0.2,
        topP: 0.8,
        topK: 40
      }
    })
  });

  if (!response.ok) {
    const errorText = await response.text();
    let errorMessage = `Gemini API lỗi: ${response.status}`;
    
    // Parse lỗi để biết chính xác nguyên nhân
    try {
      const errorJson = JSON.parse(errorText);
      if (errorJson.error) {
        errorMessage = errorJson.error.message;
        
        // Thêm mã lỗi để dễ xử lý
        if (errorJson.error.status === 'PERMISSION_DENIED') {
          errorMessage = 'API_KEY_INVALID: ' + errorMessage;
        } else if (response.status === 429) {
          errorMessage = 'QUOTA_EXCEEDED: ' + errorMessage;
        } else if (response.status === 403) {
          errorMessage = 'FORBIDDEN: ' + errorMessage;
        } else if (response.status === 404) {
          errorMessage = 'NOT_FOUND: ' + errorMessage;
        }
      }
    } catch (e) {
      // Không parse được JSON
    }
    
    throw new Error(errorMessage);
  }

  const data = await response.json();
  
  if (data.error) {
    throw new Error(data.error.message);
  }
  
  const translatedText = data.candidates[0]?.content?.parts[0]?.text;
  if (!translatedText) {
    throw new Error("Không nhận được kết quả dịch");
  }
  
  return translatedText;
}

function splitSRT(text, maxBlock = 60) {
  if (!text) return [];
  const blocks = text.trim().split(/\n\n+/);
  const chunks = [];
  for (let i = 0; i < blocks.length; i += maxBlock) {
    chunks.push(blocks.slice(i, i + maxBlock).join("\n\n"));
  }
  return chunks;
}

function mergeLinesInBlock(block) {
  if (!block) return block;
  const lines = block.split("\n");
  if (lines.length <= 3) return block;

  const index = lines[0];
  const time = lines[1];
  const text = lines.slice(2).join(" ").replace(/\s+/g, " ").trim();

  return `${index}\n${time}\n${text}`;
}

function smartMergeShortSubs(srt) {
  if (!srt || typeof srt !== 'string' || !srt.trim()) {
    return srt || '';
  }
  
  const blocks = srt.trim().split(/\n\n+/);
  const result = [];

  for (let i = 0; i < blocks.length; i++) {
    if (!blocks[i]) continue;
    
    const cur = blocks[i].split("\n");
    if (cur.length < 3) {
      result.push(blocks[i]);
      continue;
    }
    
    const next = blocks[i + 1]?.split("\n");

    if (
      next && 
      next.length >= 3 &&
      cur.slice(2).join(" ").length < 15
    ) {
      const mergedText =
        cur.slice(2).join(" ") + " " + next.slice(2).join(" ");

      const mergedBlock = `${cur[0]}
${cur[1].split(" --> ")[0]} --> ${next[1].split(" --> ")[1]}
${mergedText.replace(/\s+/g, " ").trim()}`;

      result.push(mergedBlock);
      i++; // skip next
    } else {
      result.push(blocks[i]);
    }
  }

  return result.join("\n\n");
}

function parseDictionary(dictText) {
  const dict = {};
  if (!dictText) return dict;
  
  const lines = dictText.split('\n');
  
  lines.forEach(line => {
    line = line.trim();
    if (line && line.includes('=')) {
      const [key, value] = line.split('=').map(s => s.trim());
      if (key && value) {
        dict[key] = value;
      }
    }
  });
  
  return dict;
}

function buildPrompt(chunk, dictText, customPrompt) {
  const dict = parseDictionary(dictText);
  
  let dictString = '';
  for (const [key, value] of Object.entries(dict)) {
    dictString += `- "${key}" dịch thành "${value}"\n`;
  }
  
  if (dictString === '') {
    dictString = 'Không có từ đặc biệt';
  }
  
  let prompt = customPrompt.replace('{tu_dien}', dictString);
  prompt = prompt.replace('{chunk}', chunk);
  
  return prompt;
}

app.post("/translate", upload.single("file"), async (req, res) => {
  try {
    let srtText = "";

    if (req.file) {
      srtText = req.file.buffer.toString("utf-8");
    } else {
      srtText = req.body.srt || "";
    }

    // Lấy custom settings từ request
    const apiKeys = req.body.apiKeys;
    const dictionary = req.body.dictionary || "";
    const customPrompt = req.body.customPrompt || "Dịch toàn bộ phụ đề dưới đây sang tiếng Việt. GIỮ NGUYÊN số thứ tự và mốc thời gian (định dạng -->), chỉ dịch phần text. Không thêm bất kỳ chú thích hay giải thích nào.\n\nLưu ý các từ đặc biệt:\n{tu_dien}\n\nNội dung cần dịch:\n{chunk}";

    if (!srtText.trim()) {
      return res.json({ success: false, error: "Vui lòng cung cấp file SRT hoặc nội dung SRT" });
    }

    if (!apiKeys || !apiKeys.trim()) {
      return res.json({ success: false, error: "Vui lòng cung cấp ít nhất một API Key Gemini" });
    }

    // Kiểm tra số lượng key hợp lệ
    const validKeys = parseApiKeys(apiKeys);
    if (validKeys.length === 0) {
      return res.json({ success: false, error: "Không có API key hợp lệ (phải bắt đầu bằng AIza)" });
    }

    console.log(`🚀 Bắt đầu dịch với ${validKeys.length} API key dự phòng`);

    const chunks = splitSRT(srtText, 60);
    let result = "";
    
    for (let i = 0; i < chunks.length; i++) {
      try {
        // Dùng hàm hỗ trợ nhiều key
        const translated = await translateWithMultipleKeys(chunks[i], apiKeys, dictionary, customPrompt, i);
        result += translated + "\n\n";
        console.log(`✅ Đã dịch ${i + 1}/${chunks.length}`);
      } catch (chunkError) {
        console.error(`❌ Lỗi khi dịch chunk ${i + 1}:`, chunkError);
        
        // Thử lại với tất cả key một lần nữa
        try {
          console.log(`🔄 Thử lại chunk ${i + 1} với tất cả key...`);
          failedKeys.clear(); // Reset failed keys để thử lại
          const translated = await translateWithMultipleKeys(chunks[i], apiKeys, dictionary, customPrompt, i);
          result += translated + "\n\n";
          console.log(`✅ Đã dịch ${i + 1}/${chunks.length} (sau thử lại)`);
        } catch (retryError) {
          throw new Error(`Không thể dịch chunk ${i + 1} sau khi thử tất cả key: ${chunkError.message}`);
        }
      }
    }

    // Xử lý kết quả
    let merged = "";
    if (result && typeof result === 'string') {
      merged = result
        .split(/\n\n+/)
        .map(block => mergeLinesInBlock(block))
        .join("\n\n");
    } else {
      merged = result;
    }

    merged = smartMergeShortSubs(merged);

    console.log(`✅ Dịch thành công! Đã sử dụng ${validKeys.length} key dự phòng`);
    res.json({ success: true, data: merged });
    
  } catch (e) {
    console.error("❌ Lỗi server:", e);
    res.json({ success: false, error: e.message });
  }
});

app.listen(3000, () => {
  console.log("🚀 Server chạy tại http://localhost:3000");
  console.log("📝 Đang dùng model: Gemini 2.5 Flash");
  console.log("🔑 Hỗ trợ nhiều API key dự phòng - tự động chuyển khi key hết hạn");
  console.log("⏱️ Key failed sẽ được reset sau 5 phút");
});
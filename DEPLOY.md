# Hướng dẫn deploy `studio-backend` lên Google Cloud Run

## 1. Chuẩn bị
1. Tạo 1 project trên [Google Cloud Console](https://console.cloud.google.com/) và bật **Billing** (Cloud Run yêu cầu gắn thẻ để dùng gói Always Free).
2. Cài [Google Cloud CLI (`gcloud`)](https://cloud.google.com/sdk/docs/install), sau đó mở PowerShell/Terminal và đăng nhập:
   ```powershell
   gcloud auth login
   gcloud config set project YOUR_PROJECT_ID
   ```

## 2. Bật các API cần thiết
```powershell
gcloud services enable run.googleapis.com firestore.googleapis.com cloudbuild.googleapis.com artifactregistry.googleapis.com
```

## 3. Tạo Firestore (chế độ Native)
Chạy lệnh sau để tạo database `(default)` (gói miễn phí áp dụng cho 1 database/project: 1 GiB lưu trữ, 50.000 lượt đọc/ngày, 20.000 lượt ghi/ngày):

```powershell
gcloud firestore databases create --location=us-central1 --type=firestore-native
```

*(Hoặc bật trên Web Console: **Firestore → Create database → Native mode → Location** → chọn `us-central1` hoặc `asia-southeast1` → **Create**.)*

> **Lưu ý chọn region (để tối ưu gói miễn phí):**
> - **Firestore** đều có free tier ở các single-region như `us-central1` (Mỹ) và `asia-southeast1` (Singapore).
> - **Cloud Run** tính hạn mức Always Free theo bảng giá **Tier 1** (như `us-central1`, `asia-east1`). `asia-southeast1` thuộc **Tier 2** (gần Việt Nam, độ trễ thấp hơn nhưng phí đơn vị cao hơn Tier 1).
> - Khuyến nghị đặt **cùng 1 region** cho cả Firestore và Cloud Run (chọn `us-central1` hoặc `asia-east1` nếu muốn tối đa hóa free tier; dùng `asia-southeast1` nếu ưu tiên tốc độ phản hồi).

## 4. Deploy lên Cloud Run
Đứng trong thư mục `studio-backend` và chạy (thay `YOUR_PIN`, `YOUR_GEMINI_API_KEY`, và `--region` nếu chọn region khác):

**Windows PowerShell:**
```powershell
gcloud run deploy studio-backend `
  --source . `
  --region us-central1 `
  --allow-unauthenticated `
  --min-instances=0 `
  --max-instances=1 `
  --memory=512Mi `
  --cpu=1 `
  --set-env-vars="APP_PIN=YOUR_PIN,GEMINI_API_KEY=YOUR_GEMINI_API_KEY"
```

*(Trên macOS/Linux/Git Bash, đổi dấu `` ` `` cuối dòng thành `\`.)*

- `--min-instances=0`: tự tắt về 0 khi không có request (không tốn tiền lúc nhàn rỗi).
- `--max-instances=1`: giới hạn tối đa 1 container chạy song song, tránh phát sinh chi phí ngoài ý muốn.
- `--allow-unauthenticated`: bắt buộc để trình duyệt từ GitHub Pages gọi được; server vẫn chặn toàn bộ request nếu thiếu/sai header `x-app-pin`.
- Firestore dùng sẵn **Application Default Credentials** của Cloud Run, không cần file JSON key. *(Nếu gặp lỗi `PERMISSION_DENIED` khi ghi Firestore, vào **IAM** cấp thêm role **Cloud Datastore User** (`roles/datastore.user`) cho service account mặc định của Cloud Run.)*
- Sau khi deploy xong, lưu lại **Service URL** (dạng `https://studio-backend-xxxxx.run.app`).
- **Mẹo tránh phí lẻ:** mỗi lần deploy `Cloud Build` lưu 1 image vào **Artifact Registry** (miễn phí 0.5 GB/tháng). Nếu deploy lại nhiều lần, hãy thỉnh thoảng xóa các image cũ trong mục `cloud-run-source-deploy`.

## 5. Kiểm tra nhanh sau khi deploy
```powershell
curl.exe -H "x-app-pin: YOUR_PIN" https://YOUR_SERVICE_URL/health
# Kết quả: {"ok":true}
```

## 6. Tóm tắt API cho Frontend
Mọi request đều cần header `x-app-pin: <APP_PIN>`.

- **`POST /api/gemini`**
  - Body: hỗ trợ `{ "model": "gemini-3.5-flash-lite", "payload": { ... } }` **hoặc** gửi thẳng body chuẩn Gemini REST API chứa `contents` (tùy chọn `model` trong body/query, kèm `systemInstruction`, `generationConfig`, `safetySettings`, `tools`, `cachedContent`; `model` mặc định `"gemini-3.5-flash-lite"`, hỗ trợ audio base64 tới 15 MB).
  - Trả về nguyên JSON và status code từ Google AI Studio.
- **`GET /api/sync/:app`** (`:app` là `deutsch`, `chinese` hoặc `stem`)
  - Trả về: `{ "app": "deutsch", "exists": true, "updatedAt": "2026-...", "data": { ... } }` (nếu chưa từng lưu: `exists: false, updatedAt: null, data: null`).
- **`POST /api/sync/:app`**
  - Body: với `deutsch`/`chinese`, gửi thẳng object dữ liệu học tập (`vocab`, `grammar`, `topics`, ... — ví dụ `App.appData` của `deutsch-studio` hoặc `{ version, exportedAt, vocab, grammar, topics, dailyStats }` của `chinese-studio`). Riêng `stem` chấp nhận gửi thẳng hoặc bọc trong `{ "data": { ... } }` với các trường tiến độ (`completedChapters`, `wrongAnswers`, `savedQuestions`, `skippedQuestions`, `masteredFormulas`, `flashcardProgress`, `quizStats`).
  - Trả về: `{ "ok": true, "app": "deutsch", "updatedAt": "2026-..." }`.
  - Giới hạn mỗi document Firestore là **1 MiB** (server chặn sớm ở ~900 KiB JSON với mã `413`).

## 7. Chạy thử trên máy (local)
```powershell
Copy-Item .env.example .env
# Điền APP_PIN và GEMINI_API_KEY vào file .env
npm run dev
```
*(Để test endpoint `/api/sync/*` ở local, chạy thêm `gcloud auth application-default login`.)*

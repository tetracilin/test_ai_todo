# Hướng dẫn nhanh cho kỹ sư hiện trường (WP-0)

> **English header.** One-page Vietnamese quickstart for a newly linked field engineer: link the chat account, send a first job order, and ask for a brief (not available yet) — about five minutes. It also says what to do with site photos today: keep them in the Issue or give them to the PM.
> Every Vietnamese phrase quoted below comes from `packages/shared/src/wp0-phrases.ts` (`WP0_VERB_PHRASES` and `renderWp0HelpMessage()`); the operator runbook is [`WP0-OPERATIONS.md`](WP0-OPERATIONS.md).

Bạn chỉ cần làm ba bước dưới đây. Mỗi bước khoảng một đến hai phút.

## 1. Liên kết tài khoản Discord với Paperclip

1. Trên Paperclip, chọn đúng công ty của bạn ở thanh bên trái (**Switch company**) trước đã. Sau đó vào **Settings** → **Profile**, tìm mục **Discord notifications** → phần **Discord identity**, bấm **Create link code**. Mã chỉ dùng **một lần** và **hết hạn sau 10 phút**.
2. Trong Discord, gõ lệnh `/paperclip link code:<mã>` cho bot, thay `<mã>` bằng mã vừa tạo. Hoặc gõ `/paperclip link` rồi nhập mã khi Discord hỏi.
3. Bot trả lời riêng cho bạn là tài khoản Discord đã được liên kết với Paperclip (bot không gửi thêm tin nhắn nào khác). Nếu mã hết hạn hoặc đã dùng, tạo mã mới rồi làm lại bước 2.

## 2. Gửi việc mới hoặc ảnh cho bot

Nhắn tin trực tiếp (DM) cho bot Paperclip trên Discord. Cách đang dùng được ngay:

- **Chuyển tiếp tin nhắn việc mới có chữ** cho bot: bot tự đọc và tạo Issue, rồi nhắn lại mã Issue, tiêu đề và link.
- Hoặc tự gõ: gõ `ghi nhận:` rồi viết nội dung việc trên cùng dòng, hay gõ `ghi nhận` rồi xuống dòng ghi nội dung việc.

**Ảnh hiện trường hiện chưa được lưu.** Nếu bạn gửi ảnh kèm theo một trong hai cách trên, bot chỉ ghi **tên tệp ảnh** vào mô tả Issue; bản thân ảnh không được lưu lại. Hãy tự tải ảnh lên Issue trong Paperclip, hoặc đưa ảnh cho PM. Gửi ảnh không kèm chữ thì bot chưa tự tạo Issue — bạn hãy gửi thêm nội dung việc.

## 3. Hỏi tóm tắt công việc

Gõ `tóm tắt` cho bot. **Hiện tại bản tóm tắt chưa có**: bot mới chỉ trả lời lại danh sách từ khoá ở phần phụ lục dưới đây. Trong lúc chờ, bạn xem các Issue được giao cho mình trên Paperclip.

Quên từ khoá thì gõ `trợ giúp` — bot gửi lại đúng danh sách ở phần phụ lục dưới đây.

## Khi bot không trả lời

Đây không phải lỗi của bạn. Hãy nhờ PM xử lý: đưa ảnh, tin nhắn hoặc nói trực tiếp với PM — cách nào nhanh nhất ở hiện trường cũng được. PM sẽ đưa việc đó vào đúng Issue trên Paperclip, và việc vẫn được ghi nhận bình thường, không mất. Người vận hành xem thêm [`WP0-OPERATIONS.md` §13](WP0-OPERATIONS.md#13-manual-fallback--hand-it-to-the-pm).

## Phụ lục — danh sách từ khoá bot nhận

Đây đúng là tin nhắn bot gửi lại khi bạn gõ `trợ giúp` (nguồn: `packages/shared/src/wp0-phrases.ts`, `renderWp0HelpMessage()`):

```text
Mình nhận các từ khoá sau (viết có dấu hay không dấu đều được):
- "ghi nhận" — gửi ảnh hoặc chuyển tiếp tin nhắn việc mới, mình tạo thẻ và ghi lại giúp bạn.
- "tóm tắt" — mình nhắc bạn đang ở thẻ nào, còn thiếu bằng chứng gì, việc tiếp theo là gì.
- "nộp bằng chứng" — gắn ảnh, tệp hoặc link vào thẻ làm bằng chứng để đóng được thẻ.
- "báo cáo ngày" — bản tổng hợp trong ngày cho PM/CTO: ai nộp bằng chứng gì, thẻ nào đang kẹt.
- "trợ giúp" — gửi lại đúng danh sách từ khoá này.
Gửi ảnh hoặc chuyển tiếp tin nhắn thì mình tự hiểu, không cần gõ từ khoá.
```

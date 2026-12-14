# Ngân sách kiểm tra lộ trình 110 bài

Phạm vi điều chỉnh: toàn bộ typecheck và test Docker từ 360 lên 600 giây; job GitHub Actions từ 10 lên 15 phút để chứa setup, guard tests và cleanup; thời gian controller chờ CI từ 10 lên 20 phút để bao trọn job cùng tối đa 5 phút hàng đợi. Điều chỉnh này thay thế ngân sách 360 giây trong thiết kế ngày 2026-12-01, không mở rộng curriculum quá 110 bài.

Lý do: PR #133 đã qua native 2062/2062 và Docker cục bộ, nhưng CI dừng đúng 360 giây khi mới đến bài 68. Tăng số bài và chia nhỏ typecheck để giữ bộ nhớ khiến tổng thời gian không còn vừa ngân sách cũ.

Giữ nguyên heap TypeScript 320 MiB, 50 tệp mỗi worker tuần tự, Docker 512 MiB/2 CPU/PID128, filesystem chỉ đọc, mạng none và loopback riêng. Deadline từng request và từng test 15 giây, concurrency2, mọi assertion và teardown giữ nguyên.

Các bộ kiểm tra trên máy chạy lần lượt, nghỉ 20 giây giữa lượt, chờ ít nhất 2 GiB RAM khả dụng trước khi bắt đầu. Không chạy song song các lượt nặng. Hết ngân sách vẫn dừng nhóm tiến trình và dọn đúng container của lượt đó.

Regression kiểm tra default600 được truyền đến runner, override explicit vẫn có hiệu lực, job CI có đủ thời gian cho budget cùng setup/cleanup, và controller tiếp tục chờ suốt job cùng phần hàng đợi. Toàn bộ kiểm tra thật và CI đúng head vẫn phải đạt trước squash merge; không dùng kết quả timeout làm kết quả đạt.

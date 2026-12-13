# Dữ liệu có cấu trúc (schema.org / JSON-LD)

Nguồn: Google web.dev (agent-friendly sites), Vercel agent readability, Yext, schema.org.

## Nguyên tắc

- JSON-LD trong `<script type="application/ld+json">`, render phía server cùng trang.
- Giá trị lấy từ cùng nguồn dữ liệu với HTML hiển thị và API. Không viết tay giá/giờ vào template.
- Chỉ đánh dấu cái thật sự hiển thị trên trang.
- Kiểm bằng Rich Results Test / Schema Markup Validator sau khi đổi.

## Booking

Cơ sở + giờ mở cửa + dịch vụ + hành động đặt:

```json
{
  "@context": "https://schema.org",
  "@type": "LocalBusiness",
  "name": "Tên cơ sở",
  "url": "https://example.vn",
  "telephone": "+84-...",
  "address": {"@type": "PostalAddress", "streetAddress": "...", "addressLocality": "...", "addressCountry": "VN"},
  "openingHoursSpecification": [
    {"@type": "OpeningHoursSpecification", "dayOfWeek": ["Monday","Tuesday","Wednesday","Thursday","Friday"], "opens": "08:00", "closes": "20:00"}
  ],
  "makesOffer": [{
    "@type": "Offer",
    "itemOffered": {"@type": "Service", "name": "Tên dịch vụ", "description": "..."},
    "price": "500000",
    "priceCurrency": "VND"
  }],
  "potentialAction": {
    "@type": "ReserveAction",
    "target": {"@type": "EntryPoint", "urlTemplate": "https://example.vn/dat-lich?service={service_id}", "actionPlatform": ["https://schema.org/DesktopWebPlatform","https://schema.org/MobileWebPlatform"]}
  }
}
```

Dùng loại cụ thể hơn `LocalBusiness` khi có (`HealthAndBeautyBusiness`, `SportsActivityLocation`, `MedicalClinic`...). Chính sách huỷ: hiển thị trên trang dịch vụ và trả trong API cùng một văn bản.

## LMS

```json
{
  "@context": "https://schema.org",
  "@type": "Course",
  "name": "Tên khoá học",
  "description": "...",
  "provider": {"@type": "Organization", "name": "Tên đơn vị", "sameAs": "https://example.vn"},
  "coursePrerequisites": "...",
  "educationalLevel": "Beginner",
  "inLanguage": "vi",
  "offers": [{"@type": "Offer", "category": "Paid", "price": "2000000", "priceCurrency": "VND"}],
  "hasCourseInstance": [{
    "@type": "CourseInstance",
    "courseMode": "Online",
    "startDate": "2027-01-05",
    "endDate": "2027-03-01",
    "courseSchedule": {"@type": "Schedule", "repeatFrequency": "P1W", "byDay": ["https://schema.org/Tuesday","https://schema.org/Thursday"], "startTime": "19:00", "endTime": "21:00", "scheduleTimezone": "Asia/Ho_Chi_Minh"},
    "instructor": {"@type": "Person", "name": "..."}
  }]
}
```

Trang danh sách khoá học: `ItemList` trỏ tới từng trang `Course`.

## Sitemap, llms.txt

- `sitemap.xml` có `lastmod` thật cho trang dịch vụ/khoá học.
- `llms.txt` hoặc bản Markdown: chỉ làm bản đồ dẫn đường. Nghiên cứu của Vercel cho thấy không giúp thêm nếu nội dung đã nằm trong HTML render sẵn. Không ưu tiên trước JSON-LD và API.
- Không chặn agent hợp lệ trong `robots.txt` ở trang công khai cần được tìm thấy.

export interface SeoIssueLabel {
  labelVi: string;
  defaultSuggestionVi: string;
}

const LABELS: Record<string, SeoIssueLabel> = {
  HTTP_5XX: {
    labelVi: 'Lỗi máy chủ (5xx): máy chủ trả lỗi khi tải trang',
    defaultSuggestionVi: 'Kiểm tra log máy chủ, khôi phục trang rồi crawl lại cho đến khi URL trả 200.',
  },
  HTTP_NO_RESPONSE: {
    labelVi: 'Không phản hồi / quá thời gian tải (timeout, DNS hoặc lỗi kết nối)',
    defaultSuggestionVi: 'Kiểm tra DNS, chứng chỉ HTTPS, tường lửa và thời gian chờ. Đo lại sau khi trang phản hồi.',
  },
  HTTP_4XX: {
    labelVi: 'Trang không tìm thấy hoặc bị từ chối (4xx)',
    defaultSuggestionVi: 'Khôi phục trang hoặc gỡ URL khỏi sitemap, rồi crawl lại.',
  },
  NEAR_DUPLICATE: {
    labelVi: 'Nội dung gần trùng lặp giữa nhiều trang trên website',
    defaultSuggestionVi: 'Viết thêm nội dung riêng cho từng trang hoặc gộp các trang quá giống nhau.',
  },
  ROBOTS_DISALLOW_ALL: {
    labelVi: 'robots.txt đang chặn toàn bộ website với công cụ tìm kiếm',
    defaultSuggestionVi: 'Chỉ gỡ lệnh chặn khi website sẵn sàng được lập chỉ mục. Cần người duyệt trước khi đổi.',
  },
  ROBOTS_NO_SITEMAP: {
    labelVi: 'robots.txt chưa khai báo địa chỉ sitemap',
    defaultSuggestionVi: 'Thêm dòng Sitemap trỏ tới file sitemap của website.',
  },
  REDIRECT_IN_SITEMAP: {
    labelVi: 'URL trong sitemap đang chuyển hướng sang địa chỉ khác',
    defaultSuggestionVi: 'Đưa URL đích cuối cùng vào sitemap, bỏ URL chuyển hướng.',
  },
  REDIRECT_CHAIN: {
    labelVi: 'Chuỗi chuyển hướng: trang bị chuyển qua nhiều địa chỉ trước khi tới đích',
    defaultSuggestionVi: 'Rút còn một lần chuyển hướng tới URL cuối, rồi cập nhật sitemap.',
  },
  NOINDEX_IN_SITEMAP: {
    labelVi: 'Trang gắn noindex nhưng vẫn nằm trong sitemap',
    defaultSuggestionVi: 'Bỏ noindex nếu muốn Google lập chỉ mục, hoặc gỡ trang khỏi sitemap.',
  },
  CANONICAL_MISSING: {
    labelVi: 'Thiếu thẻ canonical: trang chưa chỉ rõ địa chỉ chính thức',
    defaultSuggestionVi: 'Thêm thẻ canonical tự trỏ về chính URL của trang.',
  },
  MISSING_CANONICAL: {
    labelVi: 'Thiếu thẻ canonical: trang chưa chỉ rõ địa chỉ chính thức',
    defaultSuggestionVi: 'Thêm thẻ canonical tự trỏ về chính URL của trang.',
  },
  CANONICAL_OTHER: {
    labelVi: 'Canonical đang trỏ sang một URL khác',
    defaultSuggestionVi: 'Xác nhận đây là chủ ý gộp trang hay lỗi mẫu giao diện, rồi sửa cho đúng.',
  },
  TITLE_MISSING: {
    labelVi: 'Thiếu tiêu đề trang (thẻ title)',
    defaultSuggestionVi: 'Viết title khoảng 30-60 ký tự, có từ khóa chính của trang.',
  },
  MISSING_TITLE: {
    labelVi: 'Thiếu tiêu đề trang (thẻ title)',
    defaultSuggestionVi: 'Viết title khoảng 30-60 ký tự, có từ khóa chính của trang.',
  },
  TITLE_LENGTH: {
    labelVi: 'Độ dài tiêu đề trang chưa phù hợp',
    defaultSuggestionVi: 'Giữ title khoảng 30-60 ký tự để không bị cắt trên kết quả tìm kiếm.',
  },
  TITLE_DUPLICATE: {
    labelVi: 'Nhiều trang dùng chung một tiêu đề',
    defaultSuggestionVi: 'Viết title riêng cho từng trang, nêu điểm khác biệt.',
  },
  DUPLICATE_TITLE: {
    labelVi: 'Nhiều trang dùng chung một tiêu đề',
    defaultSuggestionVi: 'Viết title riêng cho từng trang, nêu điểm khác biệt.',
  },
  META_DESC_MISSING: {
    labelVi: 'Thiếu mô tả ngắn (meta description)',
    defaultSuggestionVi: 'Viết mô tả 70-160 ký tự, nêu lợi ích và lời kêu gọi hành động.',
  },
  MISSING_META_DESC: {
    labelVi: 'Thiếu mô tả ngắn (meta description)',
    defaultSuggestionVi: 'Viết mô tả 70-160 ký tự, nêu lợi ích và lời kêu gọi hành động.',
  },
  META_DESC_DUPLICATE: {
    labelVi: 'Nhiều trang dùng chung một mô tả ngắn',
    defaultSuggestionVi: 'Viết meta description riêng theo nội dung từng trang.',
  },
  H1_COUNT: {
    labelVi: 'Số tiêu đề H1 trên trang không đúng (nên có đúng 1 H1)',
    defaultSuggestionVi: 'Mỗi trang chỉ giữ một thẻ H1 mô tả đúng nội dung chính.',
  },
  MISSING_H1: {
    labelVi: 'Trang thiếu tiêu đề H1',
    defaultSuggestionVi: 'Thêm đúng một thẻ H1 mô tả nội dung chính của trang.',
  },
  THIN_CONTENT: {
    labelVi: 'Nội dung trang quá mỏng, ít thông tin hữu ích',
    defaultSuggestionVi: 'Bổ sung nội dung riêng, đủ ý cho người đọc theo chủ đề trang.',
  },
  NO_STRUCTURED_DATA: {
    labelVi: 'Trang chưa có dữ liệu có cấu trúc JSON-LD',
    defaultSuggestionVi: 'Thêm schema đúng với nội dung thật trên trang.',
  },
  JSON_LD_INVALID: {
    labelVi: 'JSON-LD bị lỗi cú pháp, máy không đọc được',
    defaultSuggestionVi: 'Sửa JSON-LD cho đúng cú pháp rồi kiểm tra lại.',
  },
  IMG_NO_ALT: {
    labelVi: 'Ảnh thiếu mô tả thay thế (thuộc tính alt)',
    defaultSuggestionVi: 'Thêm alt ngắn, mô tả đúng nội dung ảnh.',
  },
  ORPHAN_PAGE: {
    labelVi: 'Trang mồ côi: không có liên kết nội bộ nào trỏ tới',
    defaultSuggestionVi: 'Gắn liên kết từ trang danh mục, breadcrumb hoặc trang liên quan.',
  },
  DUPLICATE_CONTENT: {
    labelVi: 'Nội dung trùng y hệt với trang khác',
    defaultSuggestionVi: 'Gộp trang, đặt canonical, hoặc viết lại cho khác biệt.',
  },
  HOME_NOINDEX: {
    labelVi: 'Trang chủ đang gắn noindex nên công cụ tìm kiếm sẽ bỏ qua',
    defaultSuggestionVi: 'Gỡ noindex khi website sẵn sàng xuất hiện trên Google. Cần người duyệt.',
  },
  HOME_NOSNIPPET: {
    labelVi: 'Trang chủ đang chặn đoạn trích (snippet)',
    defaultSuggestionVi: 'Bỏ chặn snippet nếu muốn trang được trích dẫn trên kết quả tìm kiếm và AI.',
  },
  NO_ORG_SCHEMA: {
    labelVi: 'Thiếu schema Organization hoặc LocalBusiness',
    defaultSuggestionVi: 'Thêm schema tổ chức từ hồ sơ thật: tên, địa chỉ, liên hệ.',
  },
  NO_WEBSITE_SCHEMA: {
    labelVi: 'Thiếu schema WebSite',
    defaultSuggestionVi: 'Thêm schema WebSite kèm tên website.',
  },
  NO_SAMEAS: {
    labelVi: 'Chưa liên kết hồ sơ thương hiệu (sameAs)',
    defaultSuggestionVi: 'Thêm sameAs tới các trang hồ sơ chính thức của thương hiệu.',
  },
  NO_FAQ: {
    labelVi: 'Trang chủ chưa có FAQ có cấu trúc',
    defaultSuggestionVi: 'Thêm FAQ trả lời ngắn, đúng sự thật.',
  },
  NO_ABOUT_LINK: {
    labelVi: 'Không thấy liên kết tới trang Giới thiệu',
    defaultSuggestionVi: 'Có trang Giới thiệu nêu pháp nhân, mã số thuế và địa chỉ.',
  },
  NO_CONTACT: {
    labelVi: 'Không thấy thông tin liên hệ rõ ràng',
    defaultSuggestionVi: 'Thêm số điện thoại, email hoặc trang liên hệ dễ thấy.',
  },
  NO_LLMS_TXT: {
    labelVi: 'Chưa có file /llms.txt',
    defaultSuggestionVi: 'Tuỳ chọn. Không phải tín hiệu xếp hạng; chỉ thêm nếu muốn hướng dẫn bot AI.',
  },
  LLM_HTTP: {
    labelVi: 'Không gọi được mô hình AI khi phân tích trang',
    defaultSuggestionVi: 'Kiểm tra kết nối và hạn mức AI, rồi chạy lại bước phân tích.',
  },
  LLM_INVALID_JSON: {
    labelVi: 'Kết quả phân tích AI không đọc được',
    defaultSuggestionVi: 'Chạy lại bước phân tích. Nếu vẫn lỗi, kiểm tra phản hồi của mô hình.',
  },
};

const ALIASES: Record<string, string> = {
  MISSING_TITLE: 'TITLE_MISSING',
  DUPLICATE_TITLE: 'TITLE_DUPLICATE',
  MISSING_META_DESC: 'META_DESC_MISSING',
  MISSING_H1: 'H1_COUNT',
  MISSING_CANONICAL: 'CANONICAL_MISSING',
};

function botLabel(code: string): SeoIssueLabel | null {
  if (code.startsWith('AI_BOT_BLOCKED_')) {
    const bot = code.slice('AI_BOT_BLOCKED_'.length).replace(/_/g, ' ');
    return {
      labelVi: `Bot AI ${bot} đang bị chặn trên website`,
      defaultSuggestionVi: 'Cân nhắc cho phép bot này trong robots.txt nếu muốn xuất hiện trên kênh AI tương ứng. Cần người duyệt.',
    };
  }
  if (code.startsWith('AI_POLICY_')) {
    const bot = code.slice('AI_POLICY_'.length).replace(/_/g, ' ');
    return {
      labelVi: `Chính sách dữ liệu với bot ${bot}`,
      defaultSuggestionVi: 'Quyết định có cho bot dùng nội dung để huấn luyện mô hình hay không.',
    };
  }
  return null;
}

export function seoIssueLabel(code: string | null | undefined): SeoIssueLabel {
  const key = String(code ?? '').trim();
  if (!key) {
    return {
      labelVi: 'Mã lỗi trống: chưa xác định được loại lỗi',
      defaultSuggestionVi: 'Kiểm tra lại dữ liệu crawl và chạy lại WF01.',
    };
  }
  const direct = LABELS[key] ?? LABELS[ALIASES[key] ?? ''];
  if (direct) return direct;
  const generated = botLabel(key);
  if (generated) return generated;
  return {
    labelVi: `Mã lỗi ${key}: chưa có diễn giải chi tiết`,
    defaultSuggestionVi: `Kiểm tra mô tả của mã ${key}, sửa theo hướng dẫn trên trang, rồi crawl lại để xác nhận lỗi đã hết.`,
  };
}

export function seoIssueSuggestion(code: string | null | undefined, existing?: string | null): string {
  const given = String(existing ?? '').trim();
  if (given) return given;
  return seoIssueLabel(code).defaultSuggestionVi;
}

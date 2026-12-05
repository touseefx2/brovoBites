/**
 * Web ordering words — Admin → Landing page (online ordering card).
 * Keys are prefixed so they never clash with dictionaries.ts. Every key needs
 * both en and ur (ur falls back to en when missing).
 */
export const webOrderAdminDict = {
  en: {
    woAdminSection: "Online ordering (website)",
    woAdminSectionHint: "Customers order from the website; the counter confirms each order on the POS.",
    woAdminEnabledLabel: "Take orders on the website",
    woAdminEnabledHint:
      "When on, customers can add items to a cart on {site} and place an order; the POS rings for each new order. When off, the site shows WhatsApp ordering only. The website updates within about 3 minutes.",
    woAdminEnabledOn: "Website orders are ON",
    woAdminEnabledOff: "Website orders are OFF",
    woAdminHoursLabel: "Order hours",
    woAdminFromLabel: "From",
    woAdminToLabel: "To",
    woAdminHoursHint: "Past midnight is fine (e.g. 3:00 PM to 3:00 AM)",
    woAdminHoursInvalid: "Enter valid order hours (From and To)",
    woAdminFreeKmLabel: "Free delivery within (km)",
    woAdminFreeKmHint:
      "Shown to customers at checkout as text only — nothing is measured. The counter sets the delivery charge for every order when confirming.",
    woAdminLimitsLabel: "Order limits (stops fake / prank orders)",
    woAdminLimitsHint:
      "\"Waiting\" = not yet confirmed or cancelled at the counter. A customer over a limit is asked to wait or call. 0 = no limit. Many phones on mobile data share one connection, so keep the connection limits loose.",
    woAdminLimitIpWaitingLabel: "Waiting per connection",
    woAdminLimitIpWaitingHint: "Most waiting orders from one internet connection (Wi-Fi / mobile data).",
    woAdminLimitIpHourLabel: "Per connection per hour",
    woAdminLimitIpHourHint: "Most orders from one internet connection in one hour.",
    woAdminLimitPhoneLabel: "Waiting per phone number",
    woAdminLimitPhoneHint: "Most waiting orders for one phone number.",
    woAdminLimitOff: "No limit.",
  },
  ur: {
    woAdminSection: "آن لائن آرڈر (ویب سائٹ)",
    woAdminSectionHint: "گاہک ویب سائٹ سے آرڈر دیتے ہیں، کاؤنٹر ہر آرڈر POS پر کنفرم کرتا ہے۔",
    woAdminEnabledLabel: "ویب سائٹ پر آرڈر لیں",
    woAdminEnabledHint:
      "آن ہو تو گاہک {site} پر چیزیں کارٹ میں ڈال کر آرڈر دے سکتے ہیں، اور ہر نئے آرڈر پر POS پر گھنٹی بجتی ہے۔ آف ہو تو سائٹ پر صرف واٹس ایپ سے آرڈر ہو گا۔ ویب سائٹ تقریباً 3 منٹ میں اپ ڈیٹ ہو جاتی ہے۔",
    woAdminEnabledOn: "ویب سائٹ آرڈر آن ہیں",
    woAdminEnabledOff: "ویب سائٹ آرڈر آف ہیں",
    woAdminHoursLabel: "آرڈر کے اوقات",
    woAdminFromLabel: "سے",
    woAdminToLabel: "تک",
    woAdminHoursHint: "آدھی رات کے بعد تک بھی ٹھیک ہے (مثلاً دوپہر 3 بجے سے رات 3 بجے تک)",
    woAdminHoursInvalid: "آرڈر کے درست اوقات لکھیں (سے اور تک)",
    woAdminFreeKmLabel: "مفت ڈیلیوری (کتنے کلومیٹر تک)",
    woAdminFreeKmHint:
      "یہ صرف چیک آؤٹ پر گاہک کو لکھا ہوا دکھتا ہے — فاصلہ ناپا نہیں جاتا۔ ہر آرڈر کا ڈیلیوری چارج کاؤنٹر آرڈر کنفرم کرتے وقت لگاتا ہے۔",
    woAdminLimitsLabel: "آرڈر کی حد (جعلی / مذاق والے آرڈر روکنے کے لیے)",
    woAdminLimitsHint:
      "\"انتظار میں\" = جو کاؤنٹر پر ابھی کنفرم یا کینسل نہیں ہوا۔ حد سے زیادہ ہونے پر گاہک کو انتظار کرنے یا کال کرنے کا کہا جاتا ہے۔ 0 = کوئی حد نہیں۔ موبائل ڈیٹا پر کئی فون ایک ہی کنکشن استعمال کرتے ہیں، اس لیے کنکشن کی حد زیادہ سخت نہ رکھیں۔",
    woAdminLimitIpWaitingLabel: "ایک کنکشن سے انتظار میں",
    woAdminLimitIpWaitingHint: "ایک انٹرنیٹ کنکشن (وائی فائی / موبائل ڈیٹا) سے زیادہ سے زیادہ انتظار والے آرڈر۔",
    woAdminLimitIpHourLabel: "ایک کنکشن سے فی گھنٹہ",
    woAdminLimitIpHourHint: "ایک انٹرنیٹ کنکشن سے ایک گھنٹے میں زیادہ سے زیادہ آرڈر۔",
    woAdminLimitPhoneLabel: "ایک فون نمبر پر انتظار میں",
    woAdminLimitPhoneHint: "ایک فون نمبر پر زیادہ سے زیادہ انتظار والے آرڈر۔",
    woAdminLimitOff: "کوئی حد نہیں۔",
  },
} as const;

# THE ASCENT — مجموعهٔ اسناد پروژه

> سیستم شخصی گیمیفیکیشن + موتور عادت‌ها برای کنکور ارشد کامپیوتر؛ تاریخ قفل برنامه **16 اردیبهشت 1406**.
> نسخهٔ اسناد: **0.1 (پیش‌نویس برای تأیید)** — 22 آبان 1405 (13 نوامبر 2026).
> وضعیت: قابلیت‌های اصلی در مخزن پیاده‌سازی شده‌اند؛ این اسناد تصمیم‌ها، فرض‌ها و محدودیت‌های محصول و استقرار را ثبت می‌کنند.

## ترتیب خواندن

| # | سند | محتوا | برای چه کسی |
|---|---|---|---|
| 01 | [چشم‌انداز و روان‌شناسی](01-vision-and-psychology.md) | چرایی، اهداف/ضد‌اهداف، تحلیل انگیزهٔ Fitoloc، کنترل فرار | همه |
| 02 | [دامنهٔ کنکور و داده‌ها](02-exam-domain-and-data.md) | ساختار ۱۴۰۶، ۹۳ فصل، آزمون‌ها، هدف درصدی، منابع | همه |
| 03 | [ظرفیت و Triage](03-capacity-and-triage.md) | تقویم ۲۵ هفته، شکاف ≈ ۴۱٪، موتور اولویت‌بندی | کاربر، سازنده |
| 04 | [طراحی بازی](04-game-design.md) | داستان، XP/SS، جریمه، Comeback، Rival، باس، پاداش | کاربر، سازنده |
| 05 | [موتور عادت‌ها](05-habit-engine.md) | عادت‌های اتمی، Baseline، خواب، ورزش، ایده، مرورها | کاربر، سازنده |
| 06 | [مشخصات فیچرها](06-feature-spec.md) | ≈ ۱۱۷ فیچر با معیار پذیرش و انتشار | سازنده |
| 07 | [معماری و مدل داده](07-architecture-and-data-model.md) | استک، DB، موتورها، API، تست | سازنده |
| 08 | [UI/UX](08-ui-ux-spec.md) | توکن‌ها، صفحات، وایرفریم، تصاویر مورد نیاز | سازنده، کاربر |
| 09 | [برنامهٔ پیاده‌سازی](09-implementation-plan.md) | انتشارهای R0–R5، کارها، پروتکل، ریسک‌ها | همه |
| 10 | [تصمیم‌ها و موارد باز](10-decisions-assumptions-open-items.md) | تصمیم‌های کاربر، فرض‌های من، سؤال‌های باز | کاربر |
| 11 | [تحلیل Duolingo](11-duolingo-gamification-analysis.md) | ۲۰ مکانیک، نقدها، نگاشت Adopt/Adapt/Reject، Ghost League | همه |
| 12 | [تحلیل سبک UI مرجع](12-ui-style-analysis.md) | تحلیل دو تصویر، Tokenهای Night/Cream، کامپوننت‌ها، بنتوی دسکتاپ، پرامپت تصویر | سازنده، کاربر |
| 13 | [فهرست بزرگ ایده‌ها](13-feature-ideas-backlog.md) | ≈ ۱۳۰ ایده در ۱۱ دسته + F-DUO | همه |

**کد و Issueها** در مخزن GitHub پروژه‌اند (نقشهٔ راه R0–R5 در README ریشه). تصویرهای مرجعِ سبک بصری، چون متعلق به اپ‌های دیگرند، در مخزن گنجانده نشده‌اند.

داده‌های قابل‌ماشین: [`seed/`](seed/) (subjects، mock-exams، exam-structure، mock-chapter-budget، chapter-weights، courses، admission-targets) · پژوهش cshub: [`research/`](research/)

اسناد اجرایی (v0.2): [`adr.md`](adr.md) تصمیم‌ها · [`deploy.md`](deploy.md) استقرار · [`runbook.md`](runbook.md) عملیات · [`day0-kit.md`](day0-kit.md) کیت روز صفر · [`mascot-bible.md`](mascot-bible.md) · [`art-brief.md`](art-brief.md)

## خلاصهٔ یک‌صفحه‌ای

- **۲۵ هفته** تا کنکور؛ ظرفیت واقعی ≈ ۴۲۶ ساعت برای ۸ درس اصلی؛ تقاضای کامل ≈ ۷۲۴ ساعت → **شکاف ≈ ۴۱٪** → سیستم باید خودش **انتخاب‌گر (Triage)** باشد.
- **هدف عملیاتی (v0.2):** ۴۰٪ تراز وزنی (کف ۳۵٪، کشش ۴۵٪) — از ۲٬۵۱۸ کارنامهٔ cshub (ADR-0006).
- **قلب بازی:** Core Quest روزانه با سه سطح (Seed/Standard/Stretch)، XP غیرکاهشی + Score قابل‌منفی با سقف، سپر و Comeback، Shadow Rival، باس هفتگی جمعه‌ها، نقشهٔ ۴ قلمرو/۸۲ گره.
- **قلب عادت‌ها:** Baseline Week، Habit Stacking، قانون ۲ دقیقه، Never Miss Twice، برنامهٔ خواب تدریجی (۲۰ دقیقه/هفته)، اسلات یادگیری هفتگی.
- **مهار فرار:** Idea Vault + Detour Detector + **Builder Hour** (پاداش سازندگی بعد از درس) + Build Freeze از 7 اسفند.
- **استک:** Next.js + SQLite + Tailwind در یک کانتینر؛ موتورها خالص و تست‌پذیر؛ Event Sourcing سبک.
- **ساخت:** AI، مرحله‌به‌مرحله (R0 تا R5)، هر انتشار ≤ ۱۵ دقیقه از زمان کاربر.

## Agentic Ascent — RFC-001 / A0.2

RFC-001 product direction and the A0.2 contract set are maintained in [`agentic-ascent/`](agentic-ascent/README.md). A0.2 records current source/schema evidence, the recommended agent runtime, the versioned tool catalog, Harness and persistence contracts, privacy/permission defaults, a synthetic bilingual evaluation corpus, A1 boundaries, and owner ratification items. Approval of a document does not grant runtime permissions or authorize production changes.

Start with the [A0.2 index](agentic-ascent/README.md), then review the [current architecture inventory](agentic-ascent/05-current-architecture-inventory.md), [runtime ADR](agentic-ascent/adr/ADR-A0.2-01-agent-runtime.md), [tool catalog](agentic-ascent/tool-catalog.v1.json), and [OD01–OD08 matrix](agentic-ascent/10-a1-boundaries-and-ratification.md).

## گام بعدی
1. R0 Spark و پایهٔ R1 ساخته شد (Issueهای ۱ تا ۳۰). استقرار: `deploy.md`.
2. موارد باز کاربر: سند 10 §F.2 (Q01/Q02)، تولید تصاویر (`art-brief.md`)، آماده‌سازی سرور.
3. ادامهٔ R1: Event store/projection، Quest، Planner/Triage.

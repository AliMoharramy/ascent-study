# Agentic Ascent — product transformation proposal (RFC-001)

**Status:** Proposed for owner ratification; not an implementation authorization  
**Date:** 2026-11-29  
**Inspected upstream baseline:** `6dd1a2e3b91eead2c9cf88c4357b77e92cc4d189` (Today V2 Phase 2)  
**Audience:** Product owner, engineering, UX, security and QA

## خلاصه مدیریتی

هدف این پیشنهاد تبدیل The Ascent از یک اپلیکیشن مبتنی بر صفحات و فرم‌ها به یک سیستم مدیریت مطالعه مبتنی بر Agent است. Archie رابط اصلی مدیریت مطالعه خواهد بود: کاربر به زبان طبیعی فارسی یا انگلیسی توضیح می‌دهد چه کاری انجام داده، چه می‌خواهد یا چه چیزی تغییر کرده است؛ سیستم با استفاده از داده‌های معتبر برنامه، اطلاعات را استخراج و در جای درست ثبت می‌کند، برای اطلاعات ضروریِ نامشخص سؤال می‌پرسد، پیشنهاد برنامه را آماده می‌کند و در چارچوب اختیار تعریف‌شده اقدامات لازم را انجام می‌دهد.

- صفحات Today، Focus، Courses، Forge، Study Log، Plan و Review باقی می‌مانند؛ ابزارهای کنترل دستی و منبع مشاهده وضعیت خواهند بود.
- کارهای روزمره صریح و کم‌ریسک با مجوز قابل لغو خودکار می‌شوند؛ تغییر برنامه اصلی، حذف داده، تغییر قوانین بازی و ارسال اطلاعات خصوصی تابع کنترل مستقل خواهند بود.
- Archie خودش سؤال‌های لازم را در زمان مناسب مطرح می‌کند، نه یک فرم طولانی و تکراری. پاسخ ندادن نباید به عنوان شکست، مقدار صفر یا مجوز اقدام تعبیر شود.
- زمان مطالعه، XP، Quest، مرور، دوره و پیشرفت از سرویس‌های دامنه فعلی می‌آیند. Agent مجاز به نوشتن مستقیم در دیتابیس یا محاسبه دلخواه امتیاز نیست.
- فاز ظاهری Phase 3 قبلی به‌صورت پیشنهادی در تحول UX جدید جذب می‌شود؛ قبل از توسعه Agent، ایزوله‌سازی قطعی محیط تست شرط آغاز است.

این مجموعه، قرارداد پیشنهادی محصول و معماری است؛ پس از بازبینی و تصویب مالک، Epic و Issueهای مستقل بر اساس شناسه‌های نیازمندی آن ایجاد خواهند شد. هیچ‌یک از قابلیت‌های پیشنهادی هنوز پیاده‌سازی نشده‌اند.

## Reading order

| Document | Purpose |
|---|---|
| [01 — Product scope and UX](01-product-and-ux.md) | Product requirements, user journeys, surfaces, information architecture, accessibility |
| [02 — Architecture and safety](02-architecture-and-safety.md) | Runtime, state, privacy, policy, persistence, scheduling, failure recovery |
| [03 — Domain and tool contracts](03-domain-and-tools.md) | Data ownership, action catalog, mapping, preconditions, conversational intake |
| [04 — Delivery and acceptance](04-delivery-and-acceptance.md) | Work packages, dependencies, evaluation, rollout, decisions and gates |

## Proposal decisions

- D01: Single orchestrator with bounded workflows, not independent agents competing to mutate the same account.
- D02: Managed autonomy as the recommended opt-in mode, advisor-only by default until explicit grant.
- D03: Existing domain services remain authoritative; typed adapters are the sole path to domain mutation.
- D04: Durable run/action records and independently revocable data-sharing and execution permissions.
- D05: Deterministic missing-field detection, user-configured question windows and optional proactive delivery.
- D06: Retain current app stack and manual workflows; no mandatory vector store, model gateway migration or new microservices.
- D07: Explicitly block mutating browser suites until app/database isolation is proven; address in upstream and production sync.
- D08: No implementation, migration, deployment or issue creation follows merely from merging this documentation. Ratify the outstanding decisions in document 04 first.

## Evidence and limits

The proposal uses actual upstream code rather than the older SQLite-oriented design document for current persistence. Reviewed: [AI service](../../src/server/ai.ts), [AI domain schemas](../../src/domain/ai.ts), [event store](../../src/events/store.ts), [schema](../../src/db/schema.ts), [study logs](../../src/server/studyLogs.ts), [check-ins](../../src/server/checkins.ts), [tests](../../src/server/tests.ts), [personal tasks](../../src/server/personalTasks.ts), [courses](../../src/server/courses.ts), [reviews](../../src/server/reviews.ts), [plan](../../src/server/plan.ts), [notifications](../../src/server/notify.ts), [cron](../../app/api/cron/%5Bjob%5D/route.ts), [Today resolver](../../src/domain/nextBestAction.ts), [Today V2 design](../today-v2-contextual-intelligence.md), [existing UX](../08-ui-ux-spec.md) and [architecture](../ARCHITECTURE.md). Links above are relative to this directory and reflect the branch containing this RFC; the SHA above is the inspected source of truth.

This was a source-level design analysis, not a running-product audit, database inspection, model benchmark or legal/compliance certification. Proposed schemas, routes, SLOs and permission values are not existing contracts. No production secrets, personal logs or live account data are included.


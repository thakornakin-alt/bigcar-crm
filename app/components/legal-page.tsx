import Link from "next/link";
import type { ReactNode } from "react";

export function LegalPage({ title, children }: { title: string; children: ReactNode }) {
  return (
    <main className="min-h-screen bg-[#06080b] px-5 py-12 text-white sm:py-16">
      <article className="mx-auto max-w-3xl">
        <Link href="/" className="text-sm font-bold text-brand hover:underline">Big Car CRM</Link>
        <h1 className="mb-8 mt-4 text-3xl font-black sm:text-4xl">{title}</h1>
        <div className="space-y-7 leading-8 text-soft [&_a]:text-brand [&_a]:underline [&_h2]:mb-2 [&_h2]:text-xl [&_h2]:font-bold [&_h2]:text-white [&_p+p]:mt-3">
          {children}
        </div>
        <nav aria-label="เอกสารของ Big Car CRM" className="mt-10 flex flex-wrap gap-x-5 gap-y-2 border-t border-line pt-5 text-sm text-brand">
          <Link href="/privacy" className="hover:underline">นโยบายความเป็นส่วนตัว</Link>
          <Link href="/terms" className="hover:underline">ข้อกำหนดการใช้งาน</Link>
          <Link href="/contact" className="hover:underline">ติดต่อ Big Car</Link>
        </nav>
      </article>
    </main>
  );
}

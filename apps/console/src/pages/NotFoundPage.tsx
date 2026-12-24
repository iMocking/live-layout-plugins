/** 404 落在 ConsoleLayout 内：左栏仍在，用户从这里就能跳回两页。 */
export function NotFoundPage() {
  return (
    <section className="lh-console-notfound">
      <h2 className="lh-console-title">页面不存在</h2>
      <p className="lh-console-note">请从左侧列表选择「主题编辑器」或「运营台」。</p>
    </section>
  );
}

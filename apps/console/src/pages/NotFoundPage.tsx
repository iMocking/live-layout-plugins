/** 404 落在 ConsoleLayout 内，保留顶栏可跳回。 */
export function NotFoundPage() {
  return (
    <section className="lh-console-notfound">
      <h2 className="lh-console-title">页面不存在</h2>
      <p className="lh-console-note">请从顶栏选择「主题编辑器」或「运营台」。</p>
    </section>
  );
}

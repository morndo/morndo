import type { PageView, PagesView } from "@morndo/cockpit-api";

const pages: readonly PageView[] = [
  {
    slug: "sample-inventory", title: "Juniper shed inventory", by: "Sample Workshop", updatedAt: "2026-11-16T05:30:00Z",
    html: `<h1>Juniper shed inventory</h1>
<p>Supplies for the sample potting bench.</p>
<table>
<thead><tr><th>Item</th><th>Stock</th><th>Order code</th></tr></thead>
<tbody><tr>
<td><img alt="Green paint sample" width="32" height="24" src="data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAgAAAAGCAIAAABxZ0isAAAAEUlEQVR4nGOIbk7CihgGUgIAlEU8AUBW/2EAAAAASUVORK5CYII="> Juniper paint</td>
<td>4 tins</td><td><button data-copy="JUN-04">Copy</button></td>
</tr><tr>
<td>Birch boards</td><td>12 boards</td><td><span id="birch-code">BIR-12</span> <button data-copy-from="birch-code">Copy</button></td>
</tr></tbody>
</table>`,
  },
  {
    slug: "hostile-sample", title: "Hostile sample page", by: "Sample Workshop", updatedAt: "2026-11-16T05:00:00Z",
    html: `<h1>Hostile sample page</h1>
<script>document.title = "Changed by the sample script"; fetch("https://stock.example.test/script");</script>
<img alt="Remote sample picture" src="https://stock.example.test/picture.png" onerror="document.title = 'Changed by the sample handler'">
<link rel="stylesheet" href="https://stock.example.test/style.css">
<iframe title="Remote sample frame" src="https://stock.example.test/frame"></iframe>
<form action="https://stock.example.test/form"><button>Submit sample</button></form>
<p><a href="javascript:document.title='Changed by the sample link'">Script link</a></p>
<p><a href="https://stock.example.test/next" target="_blank">External sample link</a></p>
<p><a href="morndo://page/sample-inventory">Back to the sample inventory</a></p>`,
  },
];

export function listPages(): PagesView {
  return { items: pages.map(({ slug, title, by, updatedAt }) => ({ slug, title, by, updatedAt })) };
}

export function samplePage(slug: string): PageView | undefined {
  return pages.find(page => page.slug === slug);
}

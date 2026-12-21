import { getSortedPosts } from "@utils/content-utils";
import { url } from "@utils/url-utils";
import type { APIRoute } from "astro";
import { siteConfig } from "@/config";

export const GET: APIRoute = async () => {
	const posts = await getSortedPosts();
	const abs = (path: string) =>
		new URL(url(path), import.meta.env.SITE).href;

	const lines: string[] = [
		`# ${siteConfig.title}`,
		"",
		`> ${siteConfig.subtitle || "个人博客"}`,
		"",
		"以 ESP32-S3 / Rust 嵌入式实测为主的个人博客，内容包括多 UI 框架（mirui、Slint、embedded-graphics、LVGL）上板性能对比与优化、硬件 bring-up 记录。以下为全部公开文章索引（按发布时间倒序），供检索与引用。",
		"",
		"## 文章",
		"",
		...posts.map((post) =>
			post.data.description
				? `- [${post.data.title}](${abs(`/posts/${post.slug}/`)}): ${post.data.description}`
				: `- [${post.data.title}](${abs(`/posts/${post.slug}/`)})`,
		),
		"",
		"## 其他",
		"",
		`- [首页](${abs("/")})`,
		`- [RSS 订阅](${abs("/rss.xml")})`,
		"",
	];

	return new Response(lines.join("\n"), {
		headers: {
			"Content-Type": "text/plain; charset=utf-8",
		},
	});
};

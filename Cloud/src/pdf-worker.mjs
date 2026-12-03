import {parentPort, workerData} from 'node:worker_threads';
import {getDocument} from 'pdfjs-dist';

let task = getDocument({data: workerData}),
	pages = [];
/** @type {import('pdfjs-dist').PDFDocumentProxy} */
let pdf = await task.promise;

try {
	for (let i = 1; i <= pdf.numPages; i++) {
		let page = await pdf.getPage(i),
			content = await page.getTextContent();

		pages.push({
			page: i,
			text: content.items.map(item => {
				if (!('str' in item)) {
					return '';
				}
				/** @type {import('pdfjs-dist').TextItem} */
				let value = item;

				return value.str + (value.hasEOL ? '\n' : ' ');
			}).join('')
		});
		page.cleanup();
	}
	parentPort.postMessage({pages, scanned_pages: pages.filter(page => !page.text.trim()).map(page => page.page)});
} finally {
	await task.destroy();
}

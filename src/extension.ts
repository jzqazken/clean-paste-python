import * as vscode from 'vscode';
import * as https from 'https';

// Base URL and default model for each provider
const PROVIDERS: Record<string, { baseUrl: string; model: string }> = {
	claude: { baseUrl: 'https://api.anthropic.com/v1/', model: 'claude-haiku-5-5' },
	openai: { baseUrl: 'https://api.openai.com/v1/', model: 'gpt-6-luna' },
	gemini: { baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai/', model: 'gemini-3.5-flash-lite' },
	deepseek: { baseUrl: 'https://api.deepseek.com/v1/', model: 'deepseek-flash' },
};

// Instructions for the AI
const SYSTEM_PROMPT = `You clean up code that was copied from books, PDFs, web pages and terminals.

Fix:
1. Indentation: restore the correct indentation using 4 spaces per level, with the first line at column 0. Convert tabs to spaces.
2. Line breaks: when one statement is split across several lines inside brackets, join it into a single line.
3. Junk that is not code: remove line numbers, annotation markers such as circled numbers, page headers, page footers, page numbers, and leftover button text such as "Copy" or "Copy code".
4. Interactive sessions: remove the >>> and ... prompt markers, and remove the output lines that are not code.
5. Typographic characters: in code, replace curly quotes with straight quotes, en dashes, em dashes and minus signs with "-", and ligatures such as "ﬁ" with plain letters. Replace non-breaking spaces with normal spaces and delete zero-width characters.

Do not:
- change the contents of string literals or comments, except for the invisible characters in rule 5
- join or split the lines of a multi-line string
- rename anything, reorder anything, add code, or fix bugs

Output only the code, with no explanation and no markdown fences.`;

const TIMEOUT_MS = 30000;

function log(msg: string) {
	console.log(`[smart-paste] ${msg}`);
}

// Sends a POST request with Node's https module instead of fetch
function postJson(url: string, headers: Record<string, string>, body: string): Promise<{ status: number; body: string }> {
	return new Promise((resolve, reject) => {
		const options = {
			method: 'POST',
			headers: { ...headers, 'Content-Length': Buffer.byteLength(body).toString() },
			timeout: TIMEOUT_MS,
			autoSelectFamily: true
		} as https.RequestOptions;

		const req = https.request(url, options, res => {
			let data = '';
			res.setEncoding('utf8');
			res.on('data', chunk => { data += chunk; });
			res.on('end', () => resolve({ status: res.statusCode ?? 0, body: data }));
		});

		req.on('timeout', () => req.destroy(new Error(`no response after ${TIMEOUT_MS / 1000} seconds`)));
		req.on('error', reject);

		req.write(body);
		req.end();
	});
}

export function activate(context: vscode.ExtensionContext) {

	// Command 1: test command, shows the clipboard content
	const helloCmd = vscode.commands.registerCommand('smart-paste.helloWorld', async () => {
		const text = await vscode.env.clipboard.readText();
		vscode.window.showInformationMessage(text);
	});
	context.subscriptions.push(helloCmd);

	// Command 2: save the API key
	const setKeyCmd = vscode.commands.registerCommand('smart-paste.setApiKey', async () => {
		const key = await vscode.window.showInputBox({
			prompt: 'Paste your API key',
			password: true
		});
		if (key) {
			await context.secrets.store('apiKey', key.trim());
			vscode.window.showInformationMessage('API key saved.');
		}
	});
	context.subscriptions.push(setKeyCmd);

	// Command 3: the main command, fix the code and then paste it
	const pasteCmd = vscode.commands.registerCommand('smart-paste.paste', async () => {
		const editor = vscode.window.activeTextEditor;
		if (!editor) { return; }

		// 1. Get the API key
		const key = await context.secrets.get('apiKey');
		if (!key) {
			vscode.window.showErrorMessage('Run "Smart Paste: Set API Key" first.');
			return;
		}

		// 2. Read settings to decide which provider and model to use
		const config = vscode.workspace.getConfiguration('smartPaste');
		const provider = config.get<string>('provider', 'claude');
		const preset = PROVIDERS[provider];
		const baseUrl = provider === 'custom' ? config.get<string>('baseUrl', '') : preset.baseUrl;
		const model = config.get<string>('model', '') || (preset ? preset.model : '');
		if (!baseUrl || !model) {
			vscode.window.showErrorMessage('Smart Paste: for custom, fill in both baseUrl and model in settings.');
			return;
		}
		const url = baseUrl.replace(/\/$/, '') + '/chat/completions';

		// 3. Read the clipboard
		const text = (await vscode.env.clipboard.readText()).replace(/\r\n/g, '\n');
		if (!text.trim()) { return; }

		// 4. The whitespace before the cursor is added to every pasted line after the first
		const pos = editor.selection.active;
		const before = editor.document.lineAt(pos.line).text.slice(0, pos.character);
		const baseIndent = before.trim() === '' ? before : '';

		try {
			// 5. Send the code to the AI
			const res = await vscode.window.withProgress(
				{ location: vscode.ProgressLocation.Window, title: 'Smart Paste: fixing...' },
				() => postJson(
					url,
					{
						'Content-Type': 'application/json',
						'Authorization': `Bearer ${key}`
					},
					JSON.stringify({
						model,
						messages: [
							{ role: 'system', content: SYSTEM_PROMPT },
							{ role: 'user', content: text }
						]
					})
				)
			);

			if (res.status < 200 || res.status >= 300) {
				vscode.window.showErrorMessage(`Smart Paste: API error ${res.status}: ${res.body}`);
				return;
			}

			// 6. Take the code from the response and strip any ``` fences the AI added
			const data: any = JSON.parse(res.body);
			let fixed: string = data.choices[0].message.content;
			fixed = fixed.replace(/^```\w*\n/, '').replace(/\n```\s*$/, '');

			// 7. Safety check: after normalizing both sides, the AI may only have removed characters
			if (!isSubsequence(normalize(fixed), normalize(text))) {
				vscode.window.showWarningMessage('Smart Paste: the AI changed the code, so the original was pasted instead.');
				fixed = text;
			}

			// 8. The first line goes right after the cursor, every other line gets the cursor's indentation
			const out = fixed.split('\n')
				.map((line, i) => (i === 0 || line.trim() === '') ? line : baseIndent + line)
				.join('\n');
			await editor.edit(b => b.replace(editor.selection, out));
		} catch (e) {
			log(`ERROR: ${e}`);
			vscode.window.showErrorMessage(`Smart Paste failed: ${e}`);
		}
	});
	context.subscriptions.push(pasteCmd);
}

export function deactivate() { }

// Maps the allowed replacements to one form, then drops all whitespace,
// so the safety check does not flag them as changes
function normalize(s: string): string {
	return s
		.normalize('NFKC')                      // ligatures, full-width forms, non-breaking spaces
		.replace(/[\u200B-\u200D\uFEFF]/g, '')  // zero-width characters
		.replace(/[\u2018\u2019\u201A\u201B]/g, "'")
		.replace(/[\u201C\u201D\u201E\u201F]/g, '"')
		.replace(/[\u2010-\u2015\u2212]/g, '-') // hyphens, en dash, em dash, minus sign
		.replace(/\s/g, '');
}

// Checks whether small can be obtained from big by deleting some characters
function isSubsequence(small: string, big: string): boolean {
	let i = 0;
	for (const ch of big) {
		if (i < small.length && small[i] === ch) { i++; }
	}
	return i === small.length;
}
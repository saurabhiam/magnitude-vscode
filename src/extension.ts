import * as vscode from 'vscode';
import { MagnitudeChatProvider, type ProviderLogger } from './provider';

class OutputChannelLogger implements ProviderLogger {
	constructor(private readonly channel: vscode.OutputChannel) {}

	info(message: string): void {
		this.write('info', message);
	}

	warn(message: string): void {
		this.write('warn', message);
	}

	error(message: string): void {
		this.write('error', message);
	}

	debug(message: string): void {
		this.write('debug', message);
	}

	private write(level: string, message: string): void {
		this.channel.appendLine(`[${new Date().toISOString()}] [${level}] ${message}`);
	}
}

export function activate(context: vscode.ExtensionContext): void {
	const output = vscode.window.createOutputChannel('Magnitude');
	const logger = new OutputChannelLogger(output);
	const provider = new MagnitudeChatProvider(vscode, logger);

	const providerRegistration = vscode.lm.registerLanguageModelChatProvider('magnitude', provider);
	logger.info('Magnitude language model provider activated.');

	context.subscriptions.push(
		output,
		provider,
		providerRegistration,
		vscode.commands.registerCommand('magnitude.refreshModels', () => {
			provider.refresh();
		}),
		vscode.commands.registerCommand('magnitude.showLog', () => {
			output.show(true);
		}),
		vscode.commands.registerCommand('magnitude.showStatus', async () => {
			const status = await provider.getStatus();
			output.show(true);
			for (const line of status.lines) {
				logger.info(line);
			}
			if (status.reachable) {
				const modelCount = status.models ? `${status.models.length} model(s)` : 'models unavailable';
				const version = status.version ? ` ${status.version}` : '';
				void vscode.window.showInformationMessage(`Magnitude${version} at ${status.baseUrl}: ${modelCount}.`);
			} else {
				void vscode.window.showErrorMessage(
					`Magnitude at ${status.baseUrl} is unreachable: ${status.error ?? 'unknown error'}`
				);
			}
		}),
		vscode.workspace.onDidChangeConfiguration(event => {
			if (event.affectsConfiguration('magnitude')) {
				provider.refresh();
			}
		})
	);
}

export function deactivate(): void {
	// Disposables are owned by the extension context.
}

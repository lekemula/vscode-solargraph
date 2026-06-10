'use strict';
import * as vscode from 'vscode';
import { LanguageClient } from 'vscode-languageclient/node';

const EXCLUDED_GLOB = '{**/spec/fixtures/**,**/spec/support/**,**/spec_helper.rb,**/rails_helper.rb}';

interface CodeActionCommand {
  command: string;  // e.g. "bundle exec rspec spec/foo_spec.rb"
}
interface CodeActionResult {
  title: string;
  kind: string;
  command: {
    command: string;
    arguments: CodeActionCommand[];
  };
}

export class SolargraphTestController {
  private controller: vscode.TestController;
  private fileWatcher: vscode.FileSystemWatcher | undefined;
  private fileItems = new Map<string, vscode.TestItem>();
  // One terminal per workspace folder, keyed by folder URI string
  private terminals = new Map<string, vscode.Terminal>();
  private clientReady = false;

  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly getClient: () => LanguageClient | undefined,
  ) {
    this.controller = vscode.tests.createTestController('solargraphRspec', 'RSpec');
    context.subscriptions.push(this.controller);

    this.controller.createRunProfile('Run in Terminal', vscode.TestRunProfileKind.Run,
      (req, token) => this.runHandler(req, token), true);

    this.controller.resolveHandler = async (item) => {
      if (!item) await this.discoverAllSpecs();
    };

    // Clean up terminals when they are closed externally
    context.subscriptions.push(
      vscode.window.onDidCloseTerminal(t => {
        this.terminals.forEach((term, key) => {
          if (term === t) this.terminals.delete(key);
        });
      })
    );

    this.discoverAllSpecs();
    this.setupFileWatcher();
  }

  public markClientReady(): void { this.clientReady = true; }

  /** Called by `solargraph.runRspec` command (triggered from LSP code action) */
  public async runRspecCommand(cmd: string, workspaceFolder?: vscode.WorkspaceFolder): Promise<void> {
    const terminal = this.getOrCreateTerminal(workspaceFolder);
    terminal.show(true);  // preserve focus
    terminal.sendText(cmd);
  }

  private async discoverAllSpecs(): Promise<void> {
    for (const folder of vscode.workspace.workspaceFolders ?? []) {
      const files = await vscode.workspace.findFiles(
        new vscode.RelativePattern(folder, '**/*_spec.rb'), EXCLUDED_GLOB);
      files.forEach(f => this.addSpecFile(f));
    }
  }

  private setupFileWatcher(): void {
    this.fileWatcher = vscode.workspace.createFileSystemWatcher('**/*_spec.rb');
    this.fileWatcher.onDidCreate(uri => this.addSpecFile(uri));
    this.fileWatcher.onDidDelete(uri => this.removeSpecFile(uri));
    this.context.subscriptions.push(this.fileWatcher);
  }

  private addSpecFile(uri: vscode.Uri): void {
    const key = uri.toString();
    if (this.fileItems.has(key) || this.isExcluded(uri)) return;

    const item = this.controller.createTestItem(key, vscode.workspace.asRelativePath(uri), uri);
    item.canResolveChildren = false;

    const dirItem = this.getOrCreateDirItem(uri);
    dirItem.children.add(item);
    this.fileItems.set(key, item);
  }

  private removeSpecFile(uri: vscode.Uri): void {
    const key = uri.toString();
    const item = this.fileItems.get(key);
    if (!item) return;
    item.parent?.children.delete(item.id);
    this.fileItems.delete(key);
    if (item.parent && item.parent.children.size === 0) {
      this.controller.items.delete(item.parent.id);
    }
  }

  private getOrCreateDirItem(fileUri: vscode.Uri): vscode.TestItem {
    const folder = vscode.workspace.getWorkspaceFolder(fileUri);
    if (!folder) return this.getOrCreateRootItem();

    const relativePath = vscode.workspace.asRelativePath(fileUri);
    const parts = relativePath.split('/');
    const specDir = parts.length > 2 ? parts.slice(0, 2).join('/') : parts[0];
    const dirId = vscode.Uri.joinPath(folder.uri, specDir).toString();

    let dirItem = this.controller.items.get(dirId);
    if (!dirItem) {
      dirItem = this.controller.createTestItem(dirId, specDir,
        vscode.Uri.joinPath(folder.uri, specDir));
      dirItem.canResolveChildren = true;
      this.controller.items.add(dirItem);
    }
    return dirItem;
  }

  private getOrCreateRootItem(): vscode.TestItem {
    let root = this.controller.items.get('root');
    if (!root) {
      root = this.controller.createTestItem('root', 'spec');
      this.controller.items.add(root);
    }
    return root;
  }

  private isExcluded(uri: vscode.Uri): boolean {
    const p = uri.fsPath;
    return p.includes('/spec/fixtures/') || p.includes('/spec/support/') ||
           p.endsWith('spec_helper.rb') || p.endsWith('rails_helper.rb');
  }

  private async runHandler(request: vscode.TestRunRequest, token: vscode.CancellationToken): Promise<void> {
    const run = this.controller.createTestRun(request);

    if (!this.clientReady) {
      run.appendOutput('Solargraph is still initializing. Please try again.\r\n');
      run.end(); return;
    }
    const client = this.getClient();
    if (!client) {
      run.appendOutput('Solargraph language server is not available.\r\n');
      run.end(); return;
    }

    const filesToRun: vscode.TestItem[] = [];
    if (request.include) {
      request.include.forEach(item => {
        if (item.children.size > 0) {
          item.children.forEach(child => filesToRun.push(child));
        } else {
          filesToRun.push(item);
        }
      });
    } else {
      this.fileItems.forEach(item => filesToRun.push(item));
    }

    filesToRun.forEach(item => run.started(item));

    try {
      for (const item of filesToRun) {
        if (token.isCancellationRequested) { run.skipped(item); continue; }
        if (!item.uri) continue;

        // Ask the server for the rspec command via code action
        const actions = await client.sendRequest<CodeActionResult[]>('textDocument/codeAction', {
          textDocument: { uri: item.uri.toString() },
          range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } },
          context: { diagnostics: [] }
        });

        const runAction = actions?.find(a => a.command?.command === 'solargraph.runRspec');
        if (!runAction) {
          run.skipped(item);
          continue;
        }

        const cmd = runAction.command.arguments[0]?.command;
        if (!cmd) { run.skipped(item); continue; }

        const folder = vscode.workspace.getWorkspaceFolder(item.uri);
        const terminal = this.getOrCreateTerminal(folder);
        terminal.show(true);
        terminal.sendText(cmd);

        // Mark as enqueued — terminal output is not captured, so we can't report pass/fail
        run.appendOutput(`Running: ${cmd}\r\n`);
        run.started(item);
      }
    } catch (err: any) {
      const msg = err?.message ?? String(err);
      run.appendOutput(`Error: ${msg}\r\n`);
      filesToRun.forEach(i => run.errored(i, new vscode.TestMessage(msg)));
    } finally {
      run.end();
    }
  }

  private getOrCreateTerminal(folder?: vscode.WorkspaceFolder): vscode.Terminal {
    const key = folder?.uri.toString() ?? 'default';
    const existing = this.terminals.get(key);
    if (existing) return existing;

    const name = folder ? `${folder.name}: rspec` : 'rspec';
    const terminal = vscode.window.createTerminal({ name, cwd: folder?.uri });
    this.terminals.set(key, terminal);
    return terminal;
  }
}

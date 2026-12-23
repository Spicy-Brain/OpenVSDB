import * as vscode from 'vscode';

/**
 * Ask before something changes a production database.
 *
 * A modal message would focus its action, so that the Enter which started a
 * query, pressed twice, confirms it too. This starts on Cancel instead, and
 * keys typed by mistake do not move it.
 */
export function confirmOnProduction(question: {
  title: string;
  /** Label of the choice that goes ahead. */
  action: string;
  /** What is about to happen, one line each. */
  details: string[];
}): Promise<boolean> {
  const cancel: vscode.QuickPickItem = { label: 'Cancel' };
  const proceed: vscode.QuickPickItem = { label: `$(warning) ${question.action}` };
  const picker = vscode.window.createQuickPick();
  picker.title = question.title;
  picker.placeholder = 'Nothing has been changed yet';
  picker.items = [
    cancel,
    proceed,
    { label: '', kind: vscode.QuickPickItemKind.Separator },
    ...question.details.map((label) => ({ label })),
  ];
  picker.activeItems = [cancel];

  return new Promise((resolve) => {
    // There is nothing to search for: filtering could leave the action on top.
    picker.onDidChangeValue(() => {
      picker.value = '';
    });
    picker.onDidAccept(() => {
      const [chosen] = picker.selectedItems;
      if (chosen === proceed) {
        resolve(true);
      }
      if (chosen === proceed || chosen === cancel) {
        picker.hide();
      }
    });
    picker.onDidHide(() => {
      resolve(false);
      picker.dispose();
    });
    picker.show();
  });
}

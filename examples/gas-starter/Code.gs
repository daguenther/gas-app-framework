/**
 * Minimal Google Apps Script backend starter for gas-app-framework.
 * Copy `gas/*` into your clasp project alongside this file.
 */
const AppDb = DriveJsonEngine.create({
  folderName: '_MY_APP_DB',
  defaultPartition: 'default',
  retentionCount: 3
});

function doGet() {
  return HtmlService.createTemplateFromFile('Index')
    .evaluate()
    .setTitle('My GAS App')
    .addMetaTag('viewport', 'width=device-width, initial-scale=1');
}

function includeHtml(name) {
  return HtmlService.createHtmlOutputFromFile(name).getContent();
}

function listTasks() {
  const tasks = AppDb.collection('tasks', 'items', { pkField: 'id' });
  return tasks.query({ sortBy: 'id' });
}

function addTask(title) {
  const seq = AppDb.nextSequence('task_id', {
    scope: 'default',
    prefix: 'TSK-',
    padLength: 4
  });
  const tasks = AppDb.collection('tasks', 'items', { pkField: 'id' });
  const item = { id: seq.formatted, title: String(title || '').trim(), status: 'open' };
  tasks.upsert(item);
  return item;
}

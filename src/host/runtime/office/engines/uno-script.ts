/** 完整 LibreOffice 私有解释器执行的常驻/单次 UNO 守护驱动；仅监听命名 pipe，禁宏/禁模板外联，随 stdin 关闭或 SIGTERM 自动清场。 */
export const UNO_SCRIPT = String.raw`
import html, json, os, pathlib, shutil, signal, subprocess, sys, tempfile, threading, time, uuid
import uno
from com.sun.star.beans import PropertyValue

def props(**values):
  out = []
  for key, value in values.items():
    p = PropertyValue()
    p.Name = key
    p.Value = value
    out.append(p)
  return tuple(out)

def doc_state(doc):
  values = []
  if hasattr(doc, 'getTextFields'):
    fields = doc.getTextFields().createEnumeration()
    while fields.hasMoreElements():
      field = fields.nextElement()
      try:
        values.append(field.getPresentation(False))
      except Exception:
        pass
  if hasattr(doc, 'getDocumentIndexes'):
    indexes = doc.getDocumentIndexes()
    for index in range(indexes.getCount()):
      values.append(indexes.getByIndex(index).Anchor.String)
  try:
    controller = doc.getCurrentController()
    if doc.supportsService('com.sun.star.text.TextDocument'):
      cursor = controller.getViewCursor()
      cursor.jumpToLastPage()
      pages = int(cursor.Page)
    else:
      pages = int(controller.PageCount)
  except Exception:
    pages = None
  return {'pages': pages, 'fields': values}

FILTERS = {
  'pdf': 'writer_pdf_Export',
  'docx': 'Office Open XML Text',
  'odt': 'writer8',
  'xlsx': 'Calc MS Excel 2007 XML',
  'ods': 'calc8',
  'pptx': 'Impress MS PowerPoint 2007 XML',
  'odp': 'impress8',
  'csv': 'Text - txt - csv (StarCalc)',
  'txt': 'Text',
}

class UnoDaemon:
  def __init__(self, program, fonts, aliases):
    self.program = pathlib.Path(program)
    self.fonts = fonts
    self.aliases = aliases or {}
    self.scratch = pathlib.Path(tempfile.mkdtemp(prefix='cogent-uno-'))
    self.proc = None
    self.desktop = None

  def _write_profile(self):
    profile = self.scratch / 'profile'
    user = profile / 'user'
    user.mkdir(parents=True, exist_ok=True)
    replacements = ''
    for index, (original, substitute) in enumerate(self.aliases.items()):
      replacements += (
        '<node oor:name="cogent' + str(index) + '" oor:op="replace">'
        '<prop oor:name="ReplaceFont"><value>' + html.escape(str(original)) + '</value></prop>'
        '<prop oor:name="SubstituteFont"><value>' + html.escape(str(substitute)) + '</value></prop>'
        '<prop oor:name="Always"><value>true</value></prop>'
        '<prop oor:name="OnScreenOnly"><value>false</value></prop>'
        '</node>'
      )
    xcu = (
      '<?xml version="1.0" encoding="UTF-8"?>'
      '<oor:items xmlns:oor="http://openoffice.org/2001/registry">'
      '<item oor:path="/org.openoffice.Office.Common/Security/Scripting"><prop oor:name="MacroSecurityLevel" oor:op="fuse"><value>3</value></prop></item>'
      '<item oor:path="/org.openoffice.Office.Common/Save/Document"><prop oor:name="UpdateFromTemplate" oor:op="fuse"><value>false</value></prop></item>'
      '<item oor:path="/org.openoffice.Office.Common/Font/Substitution"><prop oor:name="Replacement" oor:op="fuse"><value>true</value></prop></item>'
      '<item oor:path="/org.openoffice.Office.Common/Font/Substitution/FontPairs">' + replacements + '</item>'
      '</oor:items>'
    )
    (user / 'registrymodifications.xcu').write_text(xcu, encoding='utf-8')
    return profile

  def ensure_started(self):
    if self.proc is not None and self.proc.poll() is None and self.desktop is not None:
      return
    self.stop_soffice()
    profile = self._write_profile()
    pipe = 'cogent_' + uuid.uuid4().hex
    soffice = self.program / ('soffice.exe' if os.name == 'nt' else 'soffice')
    env = os.environ.copy()
    env.update(SAL_USE_VCLPLUGIN='svp', SAL_DISABLE_OPENCL='1')
    if self.fonts:
      env['SAL_FONTPATH'] = self.fonts
    self.proc = subprocess.Popen(
      [
        str(soffice), '--headless', '--nologo', '--nodefault', '--nofirststartwizard', '--norestore',
        '-env:UserInstallation=' + profile.as_uri(),
        '--accept=pipe,name=' + pipe + ';urp;StarOffice.ComponentContext',
      ],
      stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, env=env
    )
    local = uno.getComponentContext()
    resolver = local.ServiceManager.createInstanceWithContext('com.sun.star.bridge.UnoUrlResolver', local)
    deadline = time.monotonic() + 30
    while True:
      try:
        context = resolver.resolve('uno:pipe,name=' + pipe + ';urp;StarOffice.ComponentContext')
        break
      except Exception:
        if self.proc.poll() is not None:
          raise RuntimeError('LibreOffice exited before UNO ready')
        if time.monotonic() > deadline:
          self.stop_soffice()
          raise RuntimeError('UNO ready timeout')
        time.sleep(0.05)
    self.desktop = context.ServiceManager.createInstanceWithContext('com.sun.star.frame.Desktop', context)

  def stop_soffice(self):
    desktop, proc = self.desktop, self.proc
    self.desktop = None
    self.proc = None
    if desktop is not None:
      try:
        desktop.terminate()
      except Exception:
        pass
    if proc is not None:
      try:
        proc.wait(timeout=3)
      except Exception:
        try:
          if os.name == 'nt':
            subprocess.run(['taskkill', '/PID', str(proc.pid), '/T', '/F'], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
          else:
            proc.kill()
          proc.wait(timeout=3)
        except Exception:
          pass

  def cleanup(self):
    self.stop_soffice()
    shutil.rmtree(self.scratch, ignore_errors=True)

  def process(self, req):
    self.ensure_started()
    source = pathlib.Path(req['input'])
    output = pathlib.Path(req['output'])
    target = req['target']
    doc = None
    try:
      doc = self.desktop.loadComponentFromURL(
        uno.systemPathToFileUrl(str(source)), '_blank', 0,
        props(Hidden=True, ReadOnly=False, MacroExecutionMode=0, UpdateDocMode=0, AskUpdate=False)
      )
      if doc is None:
        raise RuntimeError('LibreOffice did not load document')
      previous = None
      stable = False
      passes = 0
      current = {'pages': None, 'fields': []}
      for attempt in range(5):
        if hasattr(doc, 'calculateAll'):
          doc.calculateAll()
        if hasattr(doc, 'getTextFields'):
          doc.getTextFields().refresh()
        if hasattr(doc, 'getDocumentIndexes'):
          indexes = doc.getDocumentIndexes()
          for index in range(indexes.getCount()):
            indexes.getByIndex(index).update()
        current = doc_state(doc)
        passes = attempt + 1
        if current == previous:
          stable = True
          break
        previous = current
      if not stable:
        raise RuntimeError('Document fields did not converge')
      filter_name = FILTERS[target]
      if target == 'pdf':
        if doc.supportsService('com.sun.star.sheet.SpreadsheetDocument'):
          filter_name = 'calc_pdf_Export'
        elif doc.supportsService('com.sun.star.presentation.PresentationDocument'):
          filter_name = 'impress_pdf_Export'
      doc.storeToURL(
        uno.systemPathToFileUrl(str(output)),
        props(FilterName=filter_name, Overwrite=False, FilterOptions='44,34,76,1' if target == 'csv' else '')
      )
      if not output.is_file() or output.stat().st_size == 0:
        raise RuntimeError('LibreOffice produced no output')
      return {
        'fieldConverged': stable,
        'fieldPasses': passes,
        'pageCount': current['pages'],
        'calculation': 'completed' if hasattr(doc, 'calculateAll') else 'not-applicable',
        'filter': filter_name,
        'python': sys.version.split()[0],
        'fontAliases': self.aliases,
      }
    except Exception:
      if self.proc is not None and self.proc.poll() is not None:
        self.stop_soffice()
      raise
    finally:
      if doc is not None:
        try:
          doc.close(True)
        except Exception:
          self.stop_soffice()

def main():
  for stream in (sys.stdin, sys.stdout, sys.stderr):
    if hasattr(stream, 'reconfigure'):
      stream.reconfigure(encoding='utf-8')
  init_line = sys.stdin.readline()
  if not init_line:
    return
  init = json.loads(init_line)
  daemon = UnoDaemon(init['program'], init.get('fonts'), init.get('aliases'))

  def _handle_sig(_num, _frame):
    daemon.cleanup()
    sys.exit(1)

  signal.signal(signal.SIGTERM, _handle_sig)
  signal.signal(signal.SIGINT, _handle_sig)
  try:
    daemon.ensure_started()
    print(json.dumps({'ok': True, 'op': 'init', 'sofficePid': daemon.proc.pid if daemon.proc else None}, ensure_ascii=True), flush=True)
    for line in sys.stdin:
      line = line.strip()
      if not line:
        continue
      req = json.loads(line)
      if req.get('op') == 'shutdown':
        print(json.dumps({'id': req.get('id'), 'ok': True, 'result': {'shutdown': True}}, ensure_ascii=True), flush=True)
        break
      req_id = req.get('id')
      try:
        result = daemon.process(req)
        print(json.dumps({'id': req_id, 'ok': True, 'result': result}, ensure_ascii=True), flush=True)
      except Exception as exc:
        msg = str(exc)
        code = 'pagination_unresolved' if 'Document fields did not converge' in msg else 'OFFICE_CORRUPT'
        print(json.dumps({'id': req_id, 'ok': False, 'error': {'code': code, 'message': msg}}, ensure_ascii=True), flush=True)
  finally:
    daemon.cleanup()

main()
`

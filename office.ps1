# office.ps1
# Used by editors.js: lets Excel, Word or PowerPoint work on a file in the background.
# The job (a JSON file) says what to do. The original file is only read; the result goes to a new file.
$ErrorActionPreference = 'Stop'
$job = [IO.File]::ReadAllText($env:AGENT_JOB, [Text.Encoding]::UTF8) | ConvertFrom-Json
$app = $null

try {
  if ($job.action -like 'excel-*') {
    $app = New-Object -ComObject Excel.Application
    $app.Visible = $false
    $app.DisplayAlerts = $false
    $app.AutomationSecurity = 3   # never run macros
    # A wrong password gives an error instead of a hidden password window
    $book = $app.Workbooks.Open($job.file, 0, $true, [Type]::Missing, 'no-password')

    if ($job.action -eq 'excel-read') {
      $cells = New-Object Collections.ArrayList
      $sheets = New-Object Collections.ArrayList
      $truncated = $false
      foreach ($sheet in $book.Worksheets) {
        [void]$sheets.Add([string]$sheet.Name)
        if ($truncated -or $app.WorksheetFunction.CountA($sheet.Cells) -eq 0) { continue }
        try { [void]$sheet.UsedRange.Columns.AutoFit() } catch { }   # narrow columns show #### (not saved)
        foreach ($cell in $sheet.UsedRange.Cells) {
          $value = $cell.Value2
          if ($null -eq $value -or "$value" -eq '') { continue }
          if ($cells.Count -ge $job.max) { $truncated = $true; break }
          $formula = ''
          if ($cell.HasFormula) { $formula = [string]$cell.Formula }
          if ($value -isnot [double]) { $value = [string]$value }
          [void]$cells.Add(@{ s = [string]$sheet.Name; a = [string]$cell.Address($false, $false); v = $value; t = [string]$cell.Text; f = $formula })
        }
      }
      $json = @{ sheets = $sheets.ToArray(); cells = $cells.ToArray(); truncated = $truncated } | ConvertTo-Json -Depth 5 -Compress
      [IO.File]::WriteAllText($job.out, $json, (New-Object Text.UTF8Encoding $false))
    }
    else {
      foreach ($change in $job.cells) {
        if ($change.s) { $sheet = $book.Worksheets.Item([string]$change.s) } else { $sheet = $book.ActiveSheet }
        $cell = $sheet.Range([string]$change.a)
        # Phone numbers and codes like 00123 or +49155 stay text, so Excel doesn't cut them
        if ($change.v -is [string] -and $change.v -match '^(\+|0)\d+$') { $cell.NumberFormat = '@' }
        if ($change.v -is [string]) { $cell.Formula = [string]$change.v } else { $cell.Value2 = [double]$change.v }
      }
      $app.Calculate()
      $book.SaveCopyAs($job.out)
    }
    $book.Close($false)
  }
  elseif ($job.action -eq 'word-convert') {
    $app = New-Object -ComObject Word.Application
    $app.Visible = $false
    $app.DisplayAlerts = 0
    $app.AutomationSecurity = 3
    $doc = $app.Documents.Open($job.file, $false, $true, $false, 'no-password')
    $doc.SaveAs2([string]$job.out, [int]$job.format)
    $doc.Close([ref]0)
  }
  elseif ($job.action -eq 'powerpoint-convert') {
    $app = New-Object -ComObject PowerPoint.Application
    $app.AutomationSecurity = 3
    $show = $app.Presentations.Open($job.file, -1, 0, 0)
    $show.SaveAs($job.out, [int]$job.format)
    $show.Close()
  }
  else { throw "Unknown job $($job.action)" }
}
catch {
  [Console]::Error.WriteLine($_.Exception.Message)
  exit 1
}
finally {
  if ($app) {
    # PowerPoint has only one instance: don't close it if the user has presentations open
    if ($job.action -like 'powerpoint-*') { if ($app.Presentations.Count -eq 0) { $app.Quit() } }
    elseif ($job.action -like 'word-*') { $app.Quit([ref]0) }
    else { $app.Quit() }
    [void][Runtime.InteropServices.Marshal]::ReleaseComObject($app)
  }
}

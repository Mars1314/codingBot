// 「看文档」的导出：让这台电脑上的 Office 或 WPS 把文档导出成图片（演示）或 PDF（文字、表格），给码班的模型和用户看。
// 用法：maban-uia.exe --office <slides|doc|sheet> <输入文件> <输出目录> <宽度> <第一页> <最后一页>
// 标准输出一行一个 JSON：先报新开出来的程序进程（{"stage":"started","pids":[…]}，超时时桌面版结束它们），最后报结果。
// 只碰自己开的文档：连上的要是用户正开着文档的那个 Word / Excel / WPS，就什么都不做，直接放手；
// 演示（PowerPoint 只有一个实例）在用户的程序里不开窗口地打开、导出、只关自己的那份。不关用户的程序，不改它的设置。
// 实测（2026-12-26，WPS 12.1）：每次都新开一个自动化实例；冷启动 3～5 秒，打开 0.5～1 秒，两页 PPT 导出 PNG 0.5 秒，表格导出 PDF 约 3 秒。
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;

namespace Maban
{
    static class OfficeExport
    {
        static readonly string[] OfficeNames = { "POWERPNT", "WINWORD", "EXCEL" };
        static readonly string[] WpsNames = { "wpp", "wps", "et" };
        static readonly JavaScriptSerializer Json = new JavaScriptSerializer { MaxJsonLength = int.MaxValue };

        static void Emit(Dictionary<string, object> d)
        {
            Console.Out.Write(Json.Serialize(d));
            Console.Out.Write('\n');
            Console.Out.Flush();
        }

        static Dictionary<string, object> Fail(string message, string code)
        {
            Dictionary<string, object> d = new Dictionary<string, object>();
            d["ok"] = false; d["error"] = message; d["code"] = code;
            return d;
        }

        public static int Run(string[] args)
        {
            Console.OutputEncoding = new UTF8Encoding(false);
            if (args.Length < 7) { Emit(Fail("参数不够：--office <slides|doc|sheet> <输入> <输出目录> <宽度> <第一页> <最后一页>", "bad_request")); return 2; }
            int code = 1;
            // Office 的自动化接口要在单线程套间（STA）里用
            Thread t = new Thread(delegate ()
            {
                try { code = Export(args); }
                catch (Exception e) { Emit(Fail(Describe(e), "error")); code = 1; }
            });
            t.SetApartmentState(ApartmentState.STA);
            t.Start();
            t.Join();
            return code;
        }

        static string Describe(Exception e)
        {
            Exception inner = e;
            while (inner is System.Reflection.TargetInvocationException && inner.InnerException != null) inner = inner.InnerException;
            COMException com = inner as COMException;
            if (com != null) return "Office / WPS 报错（0x" + ((uint)com.ErrorCode).ToString("X8") + "）：" + com.Message;
            return inner.GetType().Name + "：" + inner.Message;
        }

        static Dictionary<int, string> Running()
        {
            Dictionary<int, string> d = new Dictionary<int, string>();
            foreach (string n in OfficeNames) foreach (Process p in Process.GetProcessesByName(n)) { d[p.Id] = n; p.Dispose(); }
            foreach (string n in WpsNames) foreach (Process p in Process.GetProcessesByName(n)) { d[p.Id] = n; p.Dispose(); }
            return d;
        }

        static object Create(string[] progIds, out string used)
        {
            foreach (string id in progIds)
            {
                Type type = Type.GetTypeFromProgID(id);
                if (type == null) continue;
                try { used = id; return Activator.CreateInstance(type); }
                catch (COMException) { }
                catch (UnauthorizedAccessException) { }
            }
            used = null;
            return null;
        }

        static void Release(object o)
        {
            if (o == null) return;
            try { if (Marshal.IsComObject(o)) Marshal.FinalReleaseComObject(o); } catch { }
        }

        static int Export(string[] args)
        {
            string kind = args[1], input = Path.GetFullPath(args[2]), outDir = Path.GetFullPath(args[3]);
            int width = Math.Max(320, Math.Min(2400, int.Parse(args[4])));
            int first = Math.Max(1, int.Parse(args[5])), last = Math.Max(first, int.Parse(args[6]));
            if (!File.Exists(input)) { Emit(Fail("没有这个文件：" + input, "no_file")); return 2; }
            Directory.CreateDirectory(outDir);
            Stopwatch sw = Stopwatch.StartNew();
            string[] progIds = kind == "slides" ? new string[] { "PowerPoint.Application", "KWPP.Application" }
                : kind == "doc" ? new string[] { "Word.Application", "KWPS.Application" }
                : new string[] { "Excel.Application", "KET.Application" };
            Dictionary<int, string> before = Running();
            string progId;
            dynamic app = Create(progIds, out progId);
            if (app == null) { Emit(Fail("这台电脑上没有装 Office 或 WPS（或者它们没登记自动化接口），渲染不了", "no_app")); return 2; }
            Dictionary<int, string> after = Running();
            List<int> started = new List<int>();
            bool wps = false;
            foreach (KeyValuePair<int, string> kv in after)
            {
                if (before.ContainsKey(kv.Key)) continue;
                started.Add(kv.Key);
                if (Array.IndexOf(WpsNames, kv.Value) >= 0) wps = true;
            }
            if (started.Count == 0) foreach (string n in after.Values) if (Array.IndexOf(WpsNames, n) >= 0) wps = true;
            Dictionary<string, object> st = new Dictionary<string, object>();
            st["stage"] = "started"; st["pids"] = started; st["app"] = wps ? "WPS" : "Microsoft Office"; st["progId"] = progId;
            Emit(st);

            int openBefore = 0;
            try { openBefore = kind == "slides" ? (int)app.Presentations.Count : kind == "doc" ? (int)app.Documents.Count : (int)app.Workbooks.Count; } catch { }
            bool ours = started.Count > 0 && openBefore == 0;
            if (!ours && kind != "slides")
            {
                // 连上的是用户正开着文档的那个程序：在里面开我们的文档会弹出窗口、记进它的最近文件，所以不碰
                Release(app);
                Emit(Fail("Office / WPS 正开着你的文档，为了不打扰你，这次先不渲染。关掉它们再试，或者先用 inspect 看文字", "busy"));
                return 3;
            }
            Dictionary<string, object> res = new Dictionary<string, object>();
            res["ok"] = true;
            res["app"] = wps ? "WPS" : "Microsoft Office";
            res["kind"] = kind;
            try
            {
                if (ours)
                {
                    try { app.DisplayAlerts = kind == "slides" ? (object)1 : kind == "doc" ? (object)0 : (object)false; } catch { }
                }
                if (kind == "slides") Slides(app, input, outDir, width, first, last, res);
                else if (kind == "doc") Doc(app, input, outDir, res);
                else Sheet(app, input, outDir, res);
            }
            finally
            {
                // 自己开出来的 Office 要 Quit，不然 Excel 会一直留在后台；WPS 放手就会自己退出（实测），不去 Quit 它
                if (ours && !wps) { try { app.Quit(); } catch { } }
                Release(app);
                app = null;
                GC.Collect();
                GC.WaitForPendingFinalizers();
                Cleanup(started);
            }
            res["ms"] = (int)sw.ElapsedMilliseconds;
            Emit(res);
            return 0;
        }

        /** 自己开出来的进程 5 秒内没退就结束掉（只结束没有窗口的：有窗口的可能是用户这时候自己打开的） */
        static void Cleanup(List<int> started)
        {
            Stopwatch w = Stopwatch.StartNew();
            while (w.ElapsedMilliseconds < 5000)
            {
                bool any = false;
                foreach (int id in started) { try { using (Process p = Process.GetProcessById(id)) any |= !p.HasExited; } catch (ArgumentException) { } }
                if (!any) return;
                Thread.Sleep(200);
            }
            foreach (int id in started)
            {
                try
                {
                    using (Process p = Process.GetProcessById(id))
                    {
                        if (!p.HasExited && p.MainWindowHandle == IntPtr.Zero) p.Kill();
                    }
                }
                catch { }
            }
        }

        static void Slides(dynamic app, string input, string outDir, int width, int first, int last, Dictionary<string, object> res)
        {
            // ReadOnly = msoTrue，Untitled = msoFalse，WithWindow = msoFalse：不开窗口
            dynamic pres = app.Presentations.Open(input, -1, 0, 0);
            try
            {
                int n = (int)pres.Slides.Count;
                double sw = (double)pres.PageSetup.SlideWidth, sh = (double)pres.PageSetup.SlideHeight;
                int height = (int)Math.Round(width * sh / Math.Max(1.0, sw));
                List<object> files = new List<object>();
                for (int i = first; i <= Math.Min(n, last); i++)
                {
                    string f = Path.Combine(outDir, "slide-" + i + ".png");
                    dynamic slide = pres.Slides.Item(i);
                    slide.Export(f, "PNG", width, height);
                    Release(slide);
                    Dictionary<string, object> one = new Dictionary<string, object>();
                    one["page"] = i; one["file"] = f; one["width"] = width; one["height"] = height;
                    files.Add(one);
                }
                res["format"] = "png";
                res["total"] = n;
                res["files"] = files;
                res["slideSize"] = new double[] { sw, sh };
            }
            finally
            {
                try { pres.Close(); } catch { }
                Release(pres);
            }
        }

        static void Doc(dynamic app, string input, string outDir, Dictionary<string, object> res)
        {
            // FileName, ConfirmConversions, ReadOnly, AddToRecentFiles
            dynamic doc = app.Documents.Open(input, false, true, false);
            try
            {
                string pdf = Path.Combine(outDir, "document.pdf");
                doc.ExportAsFixedFormat(pdf, 17); // wdExportFormatPDF
                res["format"] = "pdf";
                res["pdf"] = pdf;
                try { res["total"] = (int)doc.ComputeStatistics(2); } catch { } // wdStatisticPages
            }
            finally
            {
                try { doc.Close(0); } catch { } // wdDoNotSaveChanges
                Release(doc);
            }
        }

        static void Sheet(dynamic app, string input, string outDir, Dictionary<string, object> res)
        {
            // FileName, UpdateLinks = 0, ReadOnly。不传密码：WPS 的文字处理收到密码参数会崩（实测），有密码的文件靠桌面版的超时收场
            dynamic wb = app.Workbooks.Open(input, 0, true);
            try
            {
                string pdf = Path.Combine(outDir, "workbook.pdf");
                wb.ExportAsFixedFormat(0, pdf); // xlTypePDF：每张表按它的打印设置分页
                res["format"] = "pdf";
                res["pdf"] = pdf;
                try { res["sheets"] = (int)wb.Worksheets.Count; } catch { }
            }
            finally
            {
                try { wb.Close(false); } catch { }
                Release(wb);
            }
        }
    }
}

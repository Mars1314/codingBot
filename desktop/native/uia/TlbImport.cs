// 编译时用：把系统 UIAutomationCore.dll 里的类型库转成 .NET 能引用的 COM 接口程序集（和 tlbimp.exe 做的事一样）。
// Windows 自带的 .NET Framework 就有 TypeLibConverter，所以不用装 Windows SDK。
// 用法：TlbImport.exe <UIAutomationCore.dll> <输出的 Interop.UIAutomationClient.dll>
using System;
using System.IO;
using System.Reflection;
using System.Reflection.Emit;
using System.Runtime.InteropServices;
using System.Runtime.InteropServices.ComTypes;

class Sink : ITypeLibImporterNotifySink
{
    public void ReportEvent(ImporterEventKind kind, int code, string msg)
    {
        // 「某些参数只能按指针传」这类警告 tlbimp 也会报，码班用不到那几个方法
        if (kind == ImporterEventKind.ERROR_REFTOINVALIDTYPELIB) Console.Error.WriteLine(msg);
    }
    public Assembly ResolveRef(object typeLib) { return null; }
}

static class TlbImport
{
    [DllImport("oleaut32.dll", CharSet = CharSet.Unicode, PreserveSig = false)]
    static extern void LoadTypeLibEx(string file, int regKind, out ITypeLib lib);

    static int Main(string[] args)
    {
        if (args.Length < 2) { Console.Error.WriteLine("用法：TlbImport <类型库> <输出>"); return 2; }
        ITypeLib lib;
        LoadTypeLibEx(args[0], 2 /* REGKIND_NONE */, out lib);
        string outFile = Path.GetFullPath(args[1]);
        string dir = Path.GetDirectoryName(outFile);
        Environment.CurrentDirectory = dir;
        AssemblyBuilder asm = new TypeLibConverter().ConvertTypeLibToAssembly(lib, Path.GetFileName(outFile), TypeLibImporterFlags.None, new Sink(), null, null, "Interop.UIAutomationClient", null);
        asm.Save(Path.GetFileName(outFile));
        return 0;
    }
}

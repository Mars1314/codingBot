// 测试用：模拟「用户刚动了一下鼠标」——发一个位移为 0 的鼠标移动，刷新系统记录的最后一次输入时间，指针不会动。
using System;
using System.Runtime.InteropServices;

class Nudge
{
    [StructLayout(LayoutKind.Sequential)] struct MOUSEINPUT { public int dx; public int dy; public uint mouseData; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }
    [StructLayout(LayoutKind.Sequential)] struct INPUT { public uint type; public MOUSEINPUT mi; }
    [DllImport("user32.dll")] static extern uint SendInput(uint n, INPUT[] inputs, int size);

    static int Main()
    {
        INPUT[] a = new INPUT[1];
        a[0].type = 0;
        a[0].mi.dwFlags = 0x0001; // MOUSEEVENTF_MOVE
        return SendInput(1, a, Marshal.SizeOf(typeof(INPUT))) == 1 ? 0 : 1;
    }
}

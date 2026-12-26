// 测试用的小窗口：操控电脑的帮手（maban-uia.exe）对着它测读控件、点按钮、填字、选下拉框、选列表、删列表项。
// 开的时候不抢焦点（ShowWithoutActivation），开在屏幕右下角（第二个参数写 top 就开在正上方）；
// 标题从第一个参数来，几个测试同时跑也不会认错窗口。
using System;
using System.Drawing;
using System.Windows.Forms;

class TestForm : Form
{
    Label status;
    int clicks;
    public TestForm(string title, bool top)
    {
        Text = title;
        StartPosition = FormStartPosition.Manual;
        Rectangle wa = Screen.PrimaryScreen.WorkingArea;
        Size = new Size(420, 320);
        // top：开在屏幕正上方，正好在码班「正在操作电脑」提示条下面（测真鼠标能不能点穿提示条）
        Location = top ? new Point(wa.Left + (wa.Width - 420) / 2, wa.Top) : new Point(wa.Right - 440, wa.Bottom - 340);
        Button save = new Button { Text = "保存", Location = new Point(10, 10), Width = 80 };
        status = new Label { Text = "还没点", Location = new Point(100, 15), Width = 200 };
        save.Click += delegate { clicks++; status.Text = "已点 " + clicks + " 次"; };
        TextBox name = new TextBox { Location = new Point(10, 50), Width = 200, AccessibleName = "名字" };
        CheckBox auto = new CheckBox { Text = "自动保存", Location = new Point(10, 85), Width = 120 };
        ComboBox city = new ComboBox { Location = new Point(10, 120), Width = 150, DropDownStyle = ComboBoxStyle.DropDownList, AccessibleName = "城市" };
        city.Items.AddRange(new object[] { "北京", "上海", "深圳", "杭州" });
        ListBox list = new ListBox { Location = new Point(10, 160), Width = 150, Height = 80, AccessibleName = "文件" };
        list.Items.AddRange(new object[] { "报告.docx", "数据.xlsx", "汇报.pptx" });
        Button del = new Button { Text = "删除", Location = new Point(200, 160), Width = 80 };
        del.Click += delegate { if (list.SelectedIndex >= 0) list.Items.RemoveAt(list.SelectedIndex); };
        Button send = new Button { Text = "发送", Location = new Point(200, 200), Width = 80 };
        send.Click += delegate { status.Text = "发出去了"; };
        // 「更多」弹出一个菜单（没有标题的弹出窗口）：测弹出的菜单能不能认出来、点了菜单项以后看的是不是主窗口的变化
        Button more = new Button { Text = "更多", Location = new Point(300, 160), Width = 80 };
        ContextMenuStrip menu = new ContextMenuStrip();
        foreach (string item in new string[] { "复制", "粘贴" })
        {
            string text = item;
            menu.Items.Add(text, null, delegate { status.Text = "选了" + text; });
        }
        more.Click += delegate { menu.Show(more, new Point(0, more.Height)); };
        Controls.AddRange(new Control[] { save, status, name, auto, city, list, del, send, more });
    }
    protected override bool ShowWithoutActivation { get { return true; } }

    [STAThread]
    static void Main(string[] args)
    {
        Application.EnableVisualStyles();
        Application.Run(new TestForm(args.Length > 0 ? args[0] : "Maban UIA Test", args.Length > 1 && args[1] == "top"));
    }
}

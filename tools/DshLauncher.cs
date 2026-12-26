// dsh.exe —— 跑分入口的原生启动器。
//
// 为什么不用 .cmd：Runner 会把整段提示词作为一个参数传进来，里面可能有换行、
// 引号、& | % 这类 cmd 特殊字符。批处理的 %* 会在解析时改写它们，题目还没跑
// 就已经变形了。原生可执行文件拿到的是 Windows 已经切好的 argv，逐字节保留。
//
// 它只做四件事：找 node → 找入口脚本 → 原样转发参数 → 转发子进程输出与退出码。
//
// 另外它带一个「黑匣子」：每次启动都把 node 解析过程、子进程的 stdout/stderr
// 摘要写进 exe 同目录的 dsh-launcher.log。跑分环境里 agent_failed 只说一句
// 「agent 失败」，没有这个日志就只能靠猜。
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Text;
using System.Threading;
using System.Threading.Tasks;

internal static class DshLauncher
{
    private const int LOG_LIMIT = 64 * 1024;
    /// <summary>日志候选路径：exe 目录 → 当前目录 → 系统临时目录，按可写性依次降级。</summary>
    private static List<string> logTargets = new List<string>();

    private static int Main(string[] args)
    {
        string root = AppDomain.CurrentDomain.BaseDirectory;
        string logPath = Path.Combine(root, "dsh-launcher.log");
        logTargets = new List<string>
        {
            logPath,
            Path.Combine(SafeCurrentDirectory(), ".dsh-launcher.log"),
            Path.Combine(Path.GetTempPath(), "dsh-launcher.log"),
        };
        Log(logPath, "=== start " + DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss") + " ===");
        Log(logPath, "base=" + root + " cwd=" + SafeCurrentDirectory() + " args=" + args.Length);
        Log(logPath, "argv=" + DescribeArgs(args));

        string node = FindNode(root, logPath);
        if (string.IsNullOrEmpty(node))
        {
            Log(logPath, "FATAL 找不到 node.exe");
            Console.Error.WriteLine("[dsh] 找不到 node.exe：请设置 DSH_NODE 或把 node 放进 PATH");
            return 127;
        }
        Log(logPath, "node=" + node);

        // 优先用预打包产物（启动快、不依赖 tsx）；没有就退回 tsx 直接跑 TypeScript
        var scriptArgs = new List<string>();
        string bundle = Path.Combine(root, "dist", "bench.mjs");
        if (File.Exists(bundle))
        {
            scriptArgs.Add(bundle);
        }
        else
        {
            string tsx = Path.Combine(root, "node_modules", "tsx", "dist", "cli.mjs");
            if (!File.Exists(tsx))
            {
                Log(logPath, "FATAL 找不到 dist/bench.mjs 与 node_modules/tsx");
                Console.Error.WriteLine("[dsh] 找不到 dist/bench.mjs 与 node_modules/tsx，请先执行 npm run bench:build");
                return 127;
            }
            scriptArgs.Add(tsx);
            scriptArgs.Add(Path.Combine(root, "src", "bench.ts"));
        }
        scriptArgs.AddRange(args);
        Log(logPath, "script=" + scriptArgs[0]);

        var info = new ProcessStartInfo();
        info.FileName = node;
        info.UseShellExecute = false;
        info.RedirectStandardOutput = true;
        info.RedirectStandardError = true;
        info.StandardOutputEncoding = Encoding.UTF8;
        info.StandardErrorEncoding = Encoding.UTF8;
        info.Arguments = JoinArguments(scriptArgs);

        // 跑分平台会注入带认证的 HTTP_PROXY/HTTPS_PROXY 和临时 CA，并要求所有出站请求
        // 经过它的代理。Node 的 fetch 默认不读这些变量，必须显式打开这个开关。
        info.EnvironmentVariables["NODE_USE_ENV_PROXY"] = "1";
        Log(logPath, "proxy=" + DescribeProxy() + " extraCa=" + (Environment.GetEnvironmentVariable("NODE_EXTRA_CA_CERTS") != null));

        try
        {
            using (Process child = new Process())
            {
                child.StartInfo = info;
                child.Start();

                // 关键：字节级透传。
                // 不能把子进程输出读成字符串再用 Console.Out 写回去——.NET 会按控制台的
                // 默认代码页（中文系统是 GBK）重新编码，UTF-8 的中文就变成了非法字节，
                // 平台直接判「stdout 必须使用 UTF-8」。这里直接把字节搬运到自己的标准流，
                // 同时留一份副本进日志（只用于排查）。
                var outBuffer = new MemoryStream();
                var errBuffer = new MemoryStream();
                var copyOut = CopyTee(child.StandardOutput.BaseStream, Console.OpenStandardOutput(), outBuffer);
                var copyErr = CopyTee(child.StandardError.BaseStream, Console.OpenStandardError(), errBuffer);
                child.WaitForExit();
                Task.WaitAll(copyOut, copyErr);

                string outText = Encoding.UTF8.GetString(outBuffer.ToArray());
                string errText = Encoding.UTF8.GetString(errBuffer.ToArray());

                Log(logPath, "exit=" + child.ExitCode);
                Log(logPath, "--- stdout (" + outBuffer.Length + " bytes) ---\n" + Tail(outText, 4000));
                Log(logPath, "--- stderr (" + errText.Length + " chars) ---\n" + Tail(errText, 4000));
                return child.ExitCode;
            }
        }
        catch (Exception error)
        {
            Log(logPath, "FATAL " + error.GetType().Name + ": " + error.Message);
            Console.Error.WriteLine("[dsh] 启动失败：" + error.Message);
            return 1;
        }
    }

    /// <summary>
    /// 把 source 的字节原样搬运到 target，同时截取一份副本供日志使用。
    /// 全程不经过字符编码转换——这是 stdout 保持 UTF-8 的关键。
    /// </summary>
    private static Task CopyTee(Stream source, Stream target, MemoryStream mirror)
    {
        return Task.Run(delegate
        {
            byte[] buffer = new byte[8192];
            try
            {
                int read;
                while ((read = source.Read(buffer, 0, buffer.Length)) > 0)
                {
                    target.Write(buffer, 0, read);
                    target.Flush();
                    long room = LOG_LIMIT - mirror.Length;
                    if (room > 0) mirror.Write(buffer, 0, read < room ? read : (int)room);
                }
                target.Flush();
            }
            catch (Exception)
            {
                // 下游管道提前关闭时不再重试；已写入的内容仍然有效
            }
        });
    }

    private static string FindNode(string root, string logPath)
    {
        // 1) 构建时写下的绝对路径：跑分环境可能没有 PATH，这一条最可靠
        string hints = Path.Combine(root, "launcher-node.txt");
        if (File.Exists(hints))
        {
            string baked = File.ReadAllText(hints).Trim();
            Log(logPath, "baked node hint=" + baked + " exists=" + File.Exists(baked));
            if (baked.Length > 0 && File.Exists(baked)) return baked;
        }

        // 2) 显式环境变量
        string configured = Environment.GetEnvironmentVariable("DSH_NODE");
        if (!string.IsNullOrEmpty(configured) && File.Exists(configured))
        {
            Log(logPath, "node from DSH_NODE");
            return configured;
        }

        // 3) exe 同目录
        string local = Path.Combine(root, "node.exe");
        if (File.Exists(local)) return local;

        // 4) PATH
        string path = Environment.GetEnvironmentVariable("PATH") ?? string.Empty;
        Log(logPath, "PATH entries=" + path.Split(Path.PathSeparator).Length);
        foreach (string dir in path.Split(Path.PathSeparator))
        {
            if (dir.Trim().Length == 0) continue;
            try
            {
                string candidate = Path.Combine(dir.Trim(), "node.exe");
                if (File.Exists(candidate)) return candidate;
            }
            catch (ArgumentException)
            {
                // PATH 里有非法字符，跳过这一项
            }
        }

        // 5) 常见安装位置兜底（本机 node 由 workbuddy 管理，不在 PATH 里）
        string home = Environment.GetFolderPath(Environment.SpecialFolder.UserProfile);
        Log(logPath, "userprofile=" + home);
        if (!string.IsNullOrEmpty(home))
        {
            string versions = Path.Combine(home, ".workbuddy", "binaries", "node", "versions");
            if (Directory.Exists(versions))
            {
                List<string> dirs = new List<string>(Directory.GetDirectories(versions));
                dirs.Sort(StringComparer.OrdinalIgnoreCase);
                dirs.Reverse();
                foreach (string dir in dirs)
                {
                    string candidate = Path.Combine(dir, "node.exe");
                    if (File.Exists(candidate)) return candidate;
                }
            }
        }

        // 6) 常规安装位置
        string[] programFiles =
        {
            Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles),
            Environment.GetFolderPath(Environment.SpecialFolder.ProgramFilesX86),
        };
        foreach (string baseline in programFiles)
        {
            if (string.IsNullOrEmpty(baseline)) continue;
            string candidate = Path.Combine(baseline, "nodejs", "node.exe");
            if (File.Exists(candidate)) return candidate;
        }

        // 7) 最后再扫一遍 PATH 里可能带 node 的目录（有些环境只暴露 npm 别名）
        return null;
    }

    /// <summary>按 Windows 的 argv 规则拼接命令行：反斜杠在引号前要成对翻倍。</summary>
    private static string JoinArguments(IList<string> values)
    {
        var builder = new StringBuilder();
        for (int i = 0; i < values.Count; i++)
        {
            if (i > 0) builder.Append(' ');
            builder.Append(Quote(values[i]));
        }
        return builder.ToString();
    }

    private static string Quote(string value)
    {
        if (value.Length == 0) return "\"\"";
        bool needsQuote = value.IndexOfAny(new char[] { ' ', '\t', '\n', '\v', '"' }) >= 0;
        if (!needsQuote) return value;

        var builder = new StringBuilder("\"");
        int backslashes = 0;
        foreach (char c in value)
        {
            if (c == '\\')
            {
                backslashes++;
                continue;
            }
            if (c == '"')
            {
                builder.Append('\\', backslashes * 2 + 1);
                builder.Append('"');
                backslashes = 0;
                continue;
            }
            if (backslashes > 0)
            {
                builder.Append('\\', backslashes);
                backslashes = 0;
            }
            builder.Append(c);
        }
        // 结尾的反斜杠会被当成转义后续的闭合引号，必须翻倍
        if (backslashes > 0) builder.Append('\\', backslashes * 2);
        builder.Append('"');
        return builder.ToString();
    }

    private static string SafeCurrentDirectory()
    {
        try { return Directory.GetCurrentDirectory(); }
        catch (Exception error) { return "(不可用: " + error.Message + ")"; }
    }

    /// <summary>描述代理配置，但**不**输出账号密码——日志里不允许出现凭据。</summary>
    private static string DescribeProxy()
    {
        string[] names = { "HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy" };
        foreach (string name in names)
        {
            string value = Environment.GetEnvironmentVariable(name);
            if (string.IsNullOrEmpty(value)) continue;
            int at = value.LastIndexOf('@');
            string safe = at >= 0 ? value.Substring(at + 1) : value;
            return name + "=" + safe;
        }
        return "(none)";
    }

    /// <summary>记录收到的参数（key 与 baseurl 的敏感部分脱敏），便于排查题目内容。</summary>
    private static string DescribeArgs(string[] args)
    {
        var parts = new List<string>();
        for (int i = 0; i < args.Length; i++)
        {
            string a = args[i] ?? "";
            if (a == "--key" || a == "--baseurl")
            {
                string masked = i + 1 < args.Length && a == "--key" ? "***" : (i + 1 < args.Length ? args[i + 1] : "");
                parts.Add(a + " " + masked);
                i++;
                continue;
            }
            string one = a.Replace("\r", " ").Replace("\n", " ");
            if (one.Length > 3000) one = one.Substring(0, 3000) + "…(截断)";
            parts.Add(one);
        }
        return string.Join(" | ", parts);
    }

    private static string Tail(string text, int max)
    {
        if (string.IsNullOrEmpty(text)) return "(空)";
        return text.Length <= max ? text : "…(前略)…\n" + text.Substring(text.Length - max);
    }

    /// <summary>追加一行日志；按候选路径依次尝试，日志本身失败绝不影响主流程。</summary>
    private static void Log(string path, string message)
    {
        var targets = new List<string>();
        if (!string.IsNullOrEmpty(path)) targets.Add(path);
        targets.AddRange(logTargets);

        foreach (string target in targets)
        {
            for (int attempt = 0; attempt < 2; attempt++)
            {
                try
                {
                    File.AppendAllText(target, message + Environment.NewLine, new UTF8Encoding(false));
                    return;
                }
                catch (IOException)
                {
                    Thread.Sleep(20);
                }
                catch (Exception)
                {
                    // 这个路径不可写（例如跑分环境只放开本题工作目录），换下一个
                    break;
                }
            }
        }
    }
}
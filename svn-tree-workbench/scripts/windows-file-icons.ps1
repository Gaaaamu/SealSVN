$ErrorActionPreference = "Stop"
$ProgressPreference = "SilentlyContinue"

Add-Type -AssemblyName System.Drawing

$source = @"
using System;
using System.Drawing;
using System.Drawing.Imaging;
using System.IO;
using System.Runtime.InteropServices;

public static class SvnTreeShellIcons
{
    private const uint SHGFI_ICON = 0x000000100;
    private const uint SHGFI_SMALLICON = 0x000000001;
    private const uint SHGFI_OPENICON = 0x000000002;
    private const uint SHGFI_USEFILEATTRIBUTES = 0x000000010;
    private const uint FILE_ATTRIBUTE_DIRECTORY = 0x00000010;
    private const uint FILE_ATTRIBUTE_NORMAL = 0x00000080;

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct SHFILEINFO
    {
        public IntPtr hIcon;
        public int iIcon;
        public uint dwAttributes;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)] public string szDisplayName;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 80)] public string szTypeName;
    }

    [DllImport("shell32.dll", CharSet = CharSet.Unicode)]
    private static extern IntPtr SHGetFileInfo(string path, uint attributes, out SHFILEINFO info, uint infoSize, uint flags);

    [DllImport("user32.dll")]
    private static extern bool DestroyIcon(IntPtr icon);

    public static byte[] ReadPng(string path, bool directory, bool open)
    {
        SHFILEINFO info;
        uint flags = SHGFI_ICON | SHGFI_SMALLICON | SHGFI_USEFILEATTRIBUTES | (open ? SHGFI_OPENICON : 0);
        uint attributes = directory ? FILE_ATTRIBUTE_DIRECTORY : FILE_ATTRIBUTE_NORMAL;
        var result = SHGetFileInfo(path, attributes, out info, (uint)Marshal.SizeOf(typeof(SHFILEINFO)), flags);
        if (result == IntPtr.Zero || info.hIcon == IntPtr.Zero) return null;
        try
        {
            using (var icon = (Icon)Icon.FromHandle(info.hIcon).Clone())
            using (var bitmap = icon.ToBitmap())
            using (var stream = new MemoryStream())
            {
                bitmap.Save(stream, ImageFormat.Png);
                return stream.ToArray();
            }
        }
        finally
        {
            DestroyIcon(info.hIcon);
        }
    }
}
"@

Add-Type -TypeDefinition $source -ReferencedAssemblies System.Drawing

$requestText = [Console]::In.ReadToEnd()
$request = $requestText | ConvertFrom-Json
$result = [ordered]@{}
$genericFileBytes = [SvnTreeShellIcons]::ReadPng("file.__svn_tree_unknown_extension__", $false, $false)
$genericFileBase64 = if ($null -ne $genericFileBytes) { [Convert]::ToBase64String($genericFileBytes) } else { "" }

foreach ($rawKey in @($request.keys)) {
    $key = [string]$rawKey
    if ($key -eq "folder:closed" -or $key -eq "folder:open") {
        $bytes = [SvnTreeShellIcons]::ReadPng("folder", $true, $key -eq "folder:open")
    }
    elseif ($key.StartsWith("ext:.")) {
        $extension = $key.Substring(4)
        if ($extension.Length -gt 65 -or $extension -match '[\\/:\x00\r\n\t]') {
            continue
        }
        $bytes = [SvnTreeShellIcons]::ReadPng("file$extension", $false, $false)
    }
    else {
        continue
    }
    if ($null -ne $bytes -and $bytes.Length -le 131072) {
        $base64 = [Convert]::ToBase64String($bytes)
        if (-not $key.StartsWith("ext:.") -or $base64 -ne $genericFileBase64) {
            $result[$key] = $base64
        }
    }
}

[Console]::Out.Write(($result | ConvertTo-Json -Compress))

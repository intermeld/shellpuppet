using System;
using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Threading;
using Microsoft.Win32.SafeHandles;

// Put the supervisor in the job before starting the reader. Children inherit
// membership, while only this process holds the non-inheritable job handle.
internal static class WindowsReaderJob
{
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern SafeFileHandle CreateJobObject(IntPtr attributes, string name);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool SetInformationJobObject(SafeFileHandle job, int kind, ref ExtendedLimits info, int size);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool AssignProcessToJobObject(SafeFileHandle job, IntPtr process);

    [StructLayout(LayoutKind.Sequential)]
    private struct BasicLimits
    {
        public long ProcessTime, JobTime;
        public uint Flags;
        public UIntPtr MinimumWorkingSet, MaximumWorkingSet;
        public uint ActiveProcesses;
        public UIntPtr Affinity;
        public uint Priority, SchedulingClass;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct ExtendedLimits
    {
        public BasicLimits Basic;
        public ulong ReadOperations, WriteOperations, OtherOperations, ReadBytes, WriteBytes, OtherBytes;
        public UIntPtr ProcessMemory, JobMemory, PeakProcessMemory, PeakJobMemory;
    }

    private static int Main(string[] args)
    {
        try
        {
            using (var job = CreateJobObject(IntPtr.Zero, null))
            using (var self = Process.GetCurrentProcess())
            {
                var limits = new ExtendedLimits();
                limits.Basic.Flags = 0x2000; // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
                if (job.IsInvalid || !SetInformationJobObject(job, 9, ref limits, Marshal.SizeOf(limits)) ||
                    !AssignProcessToJobObject(job, self.Handle)) return 1;

                var start = new ProcessStartInfo(args[0], args[1]) {
                    UseShellExecute = false, CreateNoWindow = true, RedirectStandardInput = true, RedirectStandardOutput = true
                };
                int grace = int.Parse(args[2]);
                using (var reader = Process.Start(start))
                {
                    var input = new Thread(() => {
                        try
                        {
                            reader.StandardInput.AutoFlush = true;
                            string request;
                            while ((request = Console.ReadLine()) != null) reader.StandardInput.WriteLine(request);
                            reader.StandardInput.Close();
                        }
                        catch (IOException) { }
                        catch (InvalidOperationException) { return; }
                        // Pipe EOF also arrives if the daemon itself has exited.
                        try { if (!reader.WaitForExit(grace)) Environment.Exit(1); }
                        catch (InvalidOperationException) { /* The reader has already exited. */ }
                    }) { IsBackground = true };
                    input.Start();
                    string reply;
                    while ((reply = reader.StandardOutput.ReadLine()) != null) Console.WriteLine(reply);
                    reader.WaitForExit();
                    return reader.ExitCode;
                }
            }
        }
        catch (Win32Exception) { return 1; }
        catch (IOException) { return 1; }
    }
}

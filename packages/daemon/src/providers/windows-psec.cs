using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Text;
[assembly: DefaultDllImportSearchPaths(DllImportSearchPath.System32)]
public static class GlintProcessEnvironment {
  [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)]
  struct Startup {
    public int cb;
    public string reserved, desktop, title;
    public int x, y, width, height, columns, rows, fill, flags;
    public short show, reservedBytes;
    public IntPtr reservedPointer, input, output, error;
  }
  [StructLayout(LayoutKind.Sequential)] struct StartupEx {public Startup startup; public IntPtr attributes;}
  [StructLayout(LayoutKind.Sequential)] struct Created {public IntPtr process, thread; public uint processId, threadId;}

  [DllImport("processmodel.dll", ExactSpelling=true)] static extern int CreateProcessSecurityEnvironment(byte[] spec, uint size, uint flags, out IntPtr handle);
  [DllImport("processmodel.dll", ExactSpelling=true)] static extern void CloseProcessSecurityEnvironment(IntPtr handle);
  [DllImport("kernel32.dll",SetLastError=true)] static extern bool InitializeProcThreadAttributeList(IntPtr list,int count,int flags,ref IntPtr size);
  [DllImport("kernel32.dll",SetLastError=true)] static extern bool UpdateProcThreadAttribute(IntPtr list,uint flags,IntPtr attribute,IntPtr value,IntPtr size,IntPtr previous,IntPtr previousSize);
  [DllImport("kernel32.dll")] static extern void DeleteProcThreadAttributeList(IntPtr list);
  [DllImport("kernel32.dll",ExactSpelling=true)] static extern IntPtr GetEnvironmentStringsW();
  [DllImport("kernel32.dll",ExactSpelling=true)] static extern bool FreeEnvironmentStringsW(IntPtr environment);
  [DllImport("kernel32.dll")] static extern IntPtr GetStdHandle(int number);
  [DllImport("kernel32.dll",SetLastError=true)] static extern bool SetHandleInformation(IntPtr handle,uint mask,uint flags);
  [DllImport("kernel32.dll",ExactSpelling=true, CharSet=CharSet.Unicode,SetLastError=true)]
  static extern bool CreateProcessW(string image,StringBuilder args,IntPtr processSecurity,IntPtr threadSecurity,bool inherit,uint flags,IntPtr env,string cwd,ref StartupEx startup,out Created child);
  [DllImport("kernel32.dll",SetLastError=true)] static extern uint WaitForSingleObject(IntPtr handle,uint timeout);
  [DllImport("kernel32.dll",SetLastError=true)] static extern bool GetExitCodeProcess(IntPtr handle,out uint code);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);

  static void Check(bool ok, string operation) {
    if (!ok) throw new Win32Exception(Marshal.GetLastWin32Error(), operation + ": " + Marshal.GetLastWin32Error());
  }
  public static int Run(byte[] spec,string image,string commandLine,string cwd) {
    IntPtr security;
    const uint terminateOnClose=1; // PROCESS_SECURITY_ENVIRONMENT_FLAG_TERMINATE_ON_CLOSE (processmodel.h)
    int hr=CreateProcessSecurityEnvironment(spec,(uint)spec.Length,terminateOnClose,out security);
    if(hr<0) throw new InvalidOperationException("CreateProcessSecurityEnvironment: " + hr.ToString("X8"));
    IntPtr list=IntPtr.Zero, values=IntPtr.Zero, environment=IntPtr.Zero;
    bool initialized=false;
    Created child=new Created();
    try {
      IntPtr size=IntPtr.Zero;
      InitializeProcThreadAttributeList(IntPtr.Zero,2,0,ref size);
      Check(size!=IntPtr.Zero,"attribute list size");
      list=Marshal.AllocHGlobal(size);
      Check(InitializeProcThreadAttributeList(list,2,0,ref size),"attribute list");
      initialized=true;
      values=Marshal.AllocHGlobal(4*IntPtr.Size);
      Marshal.WriteIntPtr(values,security);
      Check(UpdateProcThreadAttribute(list,0,new IntPtr(0x20023),values,new IntPtr(IntPtr.Size),IntPtr.Zero,IntPtr.Zero),"security attribute");
      StartupEx startup=new StartupEx();
      startup.startup.cb=Marshal.SizeOf(typeof(StartupEx));
      startup.startup.flags=0x100;
      startup.startup.input=GetStdHandle(-10);
      startup.startup.output=GetStdHandle(-11);
      startup.startup.error=GetStdHandle(-12);
      startup.attributes=list;
      IntPtr[] pipes={startup.startup.input,startup.startup.output,startup.startup.error};
      for(int i=0;i<pipes.Length;i++){
        Check(SetHandleInformation(pipes[i],1,1),"inheritable pipe");
        Marshal.WriteIntPtr(values,(i+1)*IntPtr.Size,pipes[i]);
      }
      Check(UpdateProcThreadAttribute(list,0,new IntPtr(0x20002),IntPtr.Add(values,IntPtr.Size),new IntPtr(3*IntPtr.Size),IntPtr.Zero,IntPtr.Zero),"pipe list");
      // The bootstrap has removed its transport keys and selected the vendor's
      // private state directories. Pass that Unicode environment explicitly.
      environment=GetEnvironmentStringsW();
      Check(environment!=IntPtr.Zero,"process environment");
      const uint createUnicodeEnvironment=0x00000400;
      Check(CreateProcessW(image,new StringBuilder(commandLine),IntPtr.Zero,IntPtr.Zero,true,0x08080000|createUnicodeEnvironment,environment,cwd,ref startup,out child),"CreateProcessW");
      Check(WaitForSingleObject(child.process,0xffffffff)==0,"process wait");
      uint exitCode;
      Check(GetExitCodeProcess(child.process,out exitCode),"process result");
      return unchecked((int)exitCode);
    } finally {
      if(environment!=IntPtr.Zero)FreeEnvironmentStringsW(environment);
      if(child.thread!=IntPtr.Zero)CloseHandle(child.thread);
      if(child.process!=IntPtr.Zero)CloseHandle(child.process);
      if(initialized)DeleteProcThreadAttributeList(list);
      if(list!=IntPtr.Zero)Marshal.FreeHGlobal(list);
      if(values!=IntPtr.Zero)Marshal.FreeHGlobal(values);
      CloseProcessSecurityEnvironment(security);
    }
  }
}

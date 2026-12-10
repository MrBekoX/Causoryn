using System;
namespace Nest4
{
    public class Engine
    {
        public static void Log(string m) { Console.WriteLine(m); }
        public class Piston { public void Fire() { Log("fire"); } }
        public class Valve { public void Open() { new Piston().Fire(); } }
    }
}

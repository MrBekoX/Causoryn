using System;
namespace Nest3
{
    public class Config { public static string Path() { return "global"; } }
    public class Service
    {
        public class Config { public static string Path() { return "nested"; } }
        public string Both() { return Config.Path() + Nest3.Config.Path(); }
    }
}

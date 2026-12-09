using System;
namespace Nest2
{
    public class OrderService
    {
        public class Options { public static int Limit() { return 10; } }
        public int Go() { return Options.Limit(); }
    }
    public class UserService
    {
        public class Options { public static int Limit() { return 20; } public static int Other() { return 1; } }
        public int Go() { return Options.Limit() + Options.Other(); }
    }
}

using System;
namespace Dyn
{
    public class Plugin { public void Execute() { } }
    public class Host
    {
        public void Run(dynamic plugin) { plugin.Execute(); }
        public void Start() { Run(new Plugin()); }
    }
}

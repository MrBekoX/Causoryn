using System;
namespace Str
{
    public struct Counter
    {
        private int _n;
        public void Inc() { _n++; Log(); }
        public int Twice() { Inc(); Inc(); return _n; }
        private void Log() { }
    }
}

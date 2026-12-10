using NUnit.Framework;
namespace Calc.Tests;

public class PpTests
{
#if NET10_0_OR_GREATER
    [Test] public void Modern() { }
#else
    [Test] public void Legacy() { }
#endif
}

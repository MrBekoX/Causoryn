using Microsoft.VisualStudio.TestTools.UnitTesting;
namespace Calc.Tests;

[TestClass]
public class PpTests
{
#if NET10_0_OR_GREATER
    [TestMethod] public void Modern() { }
#else
    [TestMethod] public void Legacy() { }
#endif
}

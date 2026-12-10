using Microsoft.VisualStudio.TestTools.UnitTesting;
namespace Calc.Tests;

[TestClass]
public class LifecycleTests
{
    [ClassInitialize] public static void ClassInit(TestContext context) { }
    [TestInitialize] public void Init() { }
    [TestCleanup] public void Cleanup() { }
    [TestMethod] public void RealTest() { }
}

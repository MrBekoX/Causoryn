using Microsoft.VisualStudio.TestTools.UnitTesting;
namespace Calc.Tests;

[TestClass]
public class VisibilityTests
{
    [TestMethod] public void PublicTest() { }
    [TestMethod] internal void InternalTest() { }
    [TestMethod] private void PrivateTest() { }
    [TestMethod] public static void StaticTest() { }
}

[TestClass]
internal class InternalFixture
{
    [TestMethod] public void InInternalClass() { }
}

using Microsoft.VisualStudio.TestTools.UnitTesting;
namespace Calc.Tests;

[TestClass]
public class CalcTests
{
    public static IEnumerable<object[]> Data => new[] { new object[] { 1 }, new object[] { 2 } };
    [TestMethod] public void Adds() { Assert.AreEqual(3, 1 + 2); }
    [TestMethod] [DataRow(1, 2)] [DataRow(3, 4)] public void Sums(int a, int b) { Assert.IsTrue(a < b); }
    [DataTestMethod] [DataRow(1)] public void OldStyle(int a) { }
    [TestMethod] [DynamicData(nameof(Data))] public void Dynamic(int a) { }
    [TestMethod] [Ignore] public void Ignored() { }
    public void NotATest() { }
}

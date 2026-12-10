using Microsoft.VisualStudio.TestTools.UnitTesting;
namespace Calc.Tests;

[TestClass]
public class DataRowTests
{
    [DataRow(1)] public void OnlyDataRow(int x) { }
    [TestMethod] [DataRow(1)] public void WithTestMethod(int x) { }
}

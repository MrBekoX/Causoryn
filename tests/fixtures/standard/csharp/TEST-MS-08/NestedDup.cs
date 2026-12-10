using Microsoft.VisualStudio.TestTools.UnitTesting;
namespace Shop.Tests;

[TestClass]
public class OrderTests
{
    [TestClass] public class Create { [TestMethod] public void Works() { } }
    [TestClass] public class Delete { [TestMethod] public void Works() { } }
}

[TestClass]
public class CustomerTests
{
    [TestClass] public class Create { [TestMethod] public void Works() { } [TestMethod] public void Fails() { } }
}

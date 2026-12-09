using Xunit;
namespace Shop.Tests;

public class OrderTests
{
    public class Create { [Fact] public void Works() { } }
    public class Delete { [Fact] public void Works() { } }
}

public class CustomerTests
{
    public class Create { [Fact] public void Works() { } [Fact] public void Fails() { } }
}

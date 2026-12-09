using Microsoft.AspNetCore.Mvc;
namespace Shop.Controllers;

[ApiController]
[Route("api/[controller]")]
public class FooController : ControllerBase
{
    [Route("x")]
    [HttpGet]
    public IActionResult Get() => Ok();
}

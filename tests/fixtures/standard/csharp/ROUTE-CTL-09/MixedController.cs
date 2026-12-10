using Microsoft.AspNetCore.Mvc;
namespace Shop.Controllers;

[ApiController]
[Route("api/[controller]")]
public class MixedController : ControllerBase
{
    [HttpGet("ok")] public IActionResult Ok1() => Ok();
    [HttpGet("private")] private IActionResult Hidden1() => Ok();
    [HttpGet("protected")] protected IActionResult Hidden2() => Ok();
    [HttpGet("internal")] internal IActionResult Hidden3() => Ok();
    [HttpGet("static")] public static string Hidden4() => "x";
    [HttpGet("generic")] public IActionResult Hidden5<T>() => Ok();
}

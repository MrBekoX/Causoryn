using Microsoft.AspNetCore.Mvc;
namespace Shop.Controllers;

[ApiController]
[Route("api/[controller]")]
public class AnyController : ControllerBase
{
    [Route("any")] public IActionResult Any() => Ok();
}

using Microsoft.AspNetCore.Mvc;
namespace Shop.Controllers;

public interface IThings
{
    [HttpGet("things")] IActionResult List();
}

[ApiController]
[Route("api/[controller]")]
public class ThingsController : ControllerBase, IThings
{
    public IActionResult List() => Ok();
    [HttpGet("own")] public IActionResult Own() => Ok();
}

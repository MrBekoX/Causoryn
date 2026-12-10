using Microsoft.AspNetCore.Mvc;
namespace Shop.Areas.Admin;

[Area("Admin")]
[ApiController]
[Route("[area]/[controller]")]
public class UsersController : ControllerBase
{
    [HttpGet] public IActionResult List() => Ok();
    [HttpGet("{id}")] public IActionResult Get(int id) => Ok();
}

using Microsoft.AspNetCore.Mvc;
namespace Shop.Controllers;

public class ProductsController : CrudControllerBase
{
    [HttpPost] public IActionResult Create() => Ok();
}

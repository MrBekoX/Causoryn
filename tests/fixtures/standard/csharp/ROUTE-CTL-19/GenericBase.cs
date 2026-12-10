using Microsoft.AspNetCore.Mvc;
namespace Shop.Controllers;

public class Product { }

[ApiController]
[Route("api/[controller]")]
public class EntityController<T> : ControllerBase where T : class, new()
{
    [HttpGet] public virtual IActionResult List() => Ok();
}

public class ProductsController : EntityController<Product> { }

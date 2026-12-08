<?php

namespace App\Controller;

use Symfony\Bundle\FrameworkBundle\Controller\AbstractController;
use Symfony\Component\HttpFoundation\Response;
use Symfony\Component\Routing\Attribute\Route;

#[Route('/abs')]
abstract class AbstractOnlyController extends AbstractController
{
    #[Route('/abstract')]
    public function a(): Response
    {
        return new Response('a');
    }
}

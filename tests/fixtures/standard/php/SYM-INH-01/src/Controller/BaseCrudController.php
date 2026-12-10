<?php

namespace App\Controller;

use Symfony\Bundle\FrameworkBundle\Controller\AbstractController;
use Symfony\Component\HttpFoundation\Response;
use Symfony\Component\Routing\Attribute\Route;

abstract class BaseCrudController extends AbstractController
{
    #[Route('/list')]
    public function list(): Response
    {
        return new Response('list');
    }
}

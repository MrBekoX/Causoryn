<?php

namespace App\Controller;

use Symfony\Bundle\FrameworkBundle\Controller\AbstractController;
use Symfony\Component\HttpFoundation\Response;
use Symfony\Component\Routing\Attribute\Route;

#[Route('/section')]
final class SectionController extends AbstractController
{
    #[Route(name: 'section_index')]
    public function index(): Response
    {
        return new Response('index');
    }
}

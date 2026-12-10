<?php

use Illuminate\Support\Facades\Route;
use App\Http\Controllers\Admin;

Route::get('/admin', [Admin\DashboardController::class, 'index']);
